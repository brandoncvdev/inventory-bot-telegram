import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import { getGoogleAccessToken } from '../src/google-auth';
import { fetchRows, findRowByKey, updateCells } from '../src/sheets';
import { DOMAINS, type DomainId } from '../src/domains';
import { encodeCb } from '../src/telegram';

vi.mock('../src/google-auth', () => ({
	getGoogleAccessToken: vi.fn(),
}));

vi.mock('../src/sheets', () => ({
	fetchRows: vi.fn(),
	findRowByKey: vi.fn(),
	updateCells: vi.fn(),
}));

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const testEnv: Env = {
	GOOGLE_CLIENT_EMAIL: 'test-bot@test-project.iam.gserviceaccount.com',
	GOOGLE_PRIVATE_KEY: 'not-a-real-key',
	TELEGRAM_BOT_TOKEN: 'test-telegram-token',
	ALLOWED_USER_IDS: '111111111,222222222',
	WEBHOOK_SECRET: 'test-webhook-secret',
	SHEET_ID: 'test-sheet-id',
};

function telegramUpdate(userId: number, chatId: number, text: string) {
	return { message: { from: { id: userId }, chat: { id: chatId }, text } };
}

function telegramCallback(userId: number, chatId: number, messageId: number, data: string) {
	return { callback_query: { id: 'cbq-1', from: { id: userId }, message: { chat: { id: chatId }, message_id: messageId }, data } };
}

async function runWebhook(body: unknown, secret: string | undefined = testEnv.WEBHOOK_SECRET) {
	const request = new IncomingRequest('https://example.com/webhook', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(secret !== undefined ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {}),
		},
		body: JSON.stringify(body),
	});
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe('telegram inventory bot webhook', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.mocked(getGoogleAccessToken).mockReset().mockResolvedValue('fake-access-token');
		vi.mocked(fetchRows).mockReset();
		vi.mocked(findRowByKey).mockReset();
		vi.mocked(updateCells).mockReset();
		fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function sentTexts() {
		return fetchSpy.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).text as string);
	}

	function calledMethods() {
		return fetchSpy.mock.calls.map(([url]) => (url as string).split('/').pop());
	}

	function bodyOf(callIndex: number) {
		const [, init] = fetchSpy.mock.calls[callIndex];
		return JSON.parse((init as RequestInit).body as string);
	}

	it('rejects a request without the correct webhook secret', async () => {
		const response = await runWebhook(telegramUpdate(111111111, 1, '/ce ABC123'), 'wrong-secret');

		expect(response.status).toBe(401);
		expect(await response.text()).toBe('Unauthorized');
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('ignores an update without message text', async () => {
		const response = await runWebhook({ message: { from: { id: 111111111 }, chat: { id: 1 } } });

		expect(response.status).toBe(200);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('rejects a user outside ALLOWED_USER_IDS', async () => {
		await runWebhook(telegramUpdate(999999999, 1, '/ce ABC123'));

		expect(sentTexts()).toEqual(['No tienes permiso para usar este bot.']);
	});

	it('shows the help text listing the generated aliases for an unrecognized command', async () => {
		await runWebhook(telegramUpdate(111111111, 1, '/foo'));

		const text = sentTexts()[0];
		expect(text).toContain('/ce');
		expect(text).toContain('/es');
		expect(text).toContain('/li');
		expect(text).toContain('/menu');
		expect(getGoogleAccessToken).not.toHaveBeenCalled();
	});

	describe.each<[string, DomainId]>([
		['/ce', 'equipo'],
		['/cs', 'servidor'],
		['/ci', 'impresora'],
	])('%s consultar', (alias, domainId) => {
		const domain = DOMAINS[domainId];

		it(`routes to the ${domainId} domain and replies with the row data when the key is found`, async () => {
			const row = domain.fields.map((_, index) => `value-${index}`);
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row });

			await runWebhook(telegramUpdate(111111111, 1, `${alias} KEY1`));

			expect(findRowByKey).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }), 'KEY1');
			const text = sentTexts()[0];
			expect(text).toContain(`${domain.fields[0].label}: value-0`);
			expect(text).toContain(`${domain.fields[1].label}: value-1`);
		});

		it(`routes to the ${domainId} domain and replies with a not-found message when the key does not exist`, async () => {
			vi.mocked(findRowByKey).mockResolvedValue(null);

			await runWebhook(telegramUpdate(111111111, 1, `${alias} NOPE`));

			expect(sentTexts()[0]).toContain('NOPE');
			expect(updateCells).not.toHaveBeenCalled();
		});
	});

	describe.each<[string, DomainId]>([
		['/ee', 'equipo'],
		['/es', 'servidor'],
		['/ei', 'impresora'],
	])('%s editar', (alias, domainId) => {
		const domain = DOMAINS[domainId];

		it(`routes to the ${domainId} domain and rejects an unrecognized field`, async () => {
			await runWebhook(telegramUpdate(111111111, 1, `${alias} KEY1 not-a-real-field valor`));

			expect(updateCells).not.toHaveBeenCalled();
			expect(sentTexts()[0]).toContain('no reconocido');
		});

		it(`routes to the ${domainId} domain, updates the matching cell and confirms`, async () => {
			const editableField = domain.fields.find((f) => f.editable)!;
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row: [] });

			await runWebhook(telegramUpdate(111111111, 1, `${alias} KEY1 ${editableField.id} nuevo valor`));

			expect(updateCells).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }), 5, [
				{ fieldId: editableField.id, value: 'nuevo valor' },
			]);
			expect(sentTexts()).toEqual([expect.stringContaining('nuevo valor')]);
		});

		it(`routes to the ${domainId} domain and replies with a not-found message when the key does not exist`, async () => {
			vi.mocked(findRowByKey).mockResolvedValue(null);
			const editableField = domain.fields.find((f) => f.editable)!;

			await runWebhook(telegramUpdate(111111111, 1, `${alias} NOPE ${editableField.id} valor`));

			expect(updateCells).not.toHaveBeenCalled();
			expect(sentTexts()[0]).toContain('NOPE');
		});
	});

	describe.each<[string, DomainId]>([
		['/le', 'equipo'],
		['/ls', 'servidor'],
		['/li', 'impresora'],
	])('%s listar pagination', (alias, domainId) => {
		const domain = DOMAINS[domainId];

		function rowsFor(count: number) {
			return Array.from({ length: count }, (_, i) =>
				domain.fields.map((_, fieldIndex) => (fieldIndex === 0 ? `KEY${i}` : `field-${fieldIndex}-${i}`)),
			);
		}

		it(`shows page 1 of 2 for ${domainId} with 10 rows and a forward-only nav row when there are 12 records`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(12) });

			await runWebhook(telegramUpdate(111111111, 1, alias));

			expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }));
			expect(calledMethods()).toEqual(['sendMessage']);
			const body = bodyOf(0);
			expect(body.text).toContain('página 1 de 2');
			const keyboardRows = body.reply_markup.inline_keyboard;
			expect(keyboardRows).toHaveLength(11);
			expect(keyboardRows[0][0].text).toBe(domain.listLabel(rowsFor(12)[0]));
			const navRow = keyboardRows.at(-1);
			expect(navRow.some((b: { text: string }) => b.text === '◀')).toBe(false);
			expect(navRow.some((b: { text: string }) => b.text === '▶')).toBe(true);
		});

		it(`advances to page 2 for ${domainId} via editMessageText (not a new message) when the ▶ callback fires`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(12) });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '2'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.message_id).toBe(77);
			expect(body.text).toContain('página 2 de 2');
			const navRow = body.reply_markup.inline_keyboard.at(-1);
			expect(navRow.some((b: { text: string }) => b.text === '◀')).toBe(true);
			expect(navRow.some((b: { text: string }) => b.text === '▶')).toBe(false);
		});

		it(`goes back to page 1 for ${domainId} via editMessageText when the ◀ callback fires`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(12) });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '1'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toContain('página 1 de 2');
		});
	});

	it('/menu replies with a text-based domain selector and fetches no Google access token', async () => {
		await runWebhook(telegramUpdate(111111111, 1, '/menu'));

		const text = sentTexts()[0];
		expect(text).toContain('Equipo');
		expect(text).toContain('Servidor');
		expect(text).toContain('Impresora');
		expect(getGoogleAccessToken).not.toHaveBeenCalled();
	});

	describe('removed-command cutover', () => {
		it('replies with the deprecation notice for the literal /consultar command and fetches no token', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/consultar ABC123'));

			expect(sentTexts()).toEqual(['Ese comando ya no existe. Usa /ce <no-control> o abre /menu.']);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('replies with the deprecation notice for the literal /editar command and fetches no token', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/editar ABC123 usuario Juan'));

			expect(sentTexts()).toEqual(['Ese comando ya no existe. Usa /ce <no-control> o abre /menu.']);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('does not treat /consultarx or /editarx as the deprecated commands', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/consultarx ABC123'));

			expect(sentTexts()[0]).not.toContain('Ese comando ya no existe');
		});
	});

	it('replies with a generic error message when Google auth fails', async () => {
		vi.mocked(getGoogleAccessToken).mockRejectedValue(new Error('boom'));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await runWebhook(telegramUpdate(111111111, 1, '/ce ABC123'));

		expect(sentTexts()).toEqual(['Ocurrió un error procesando tu solicitud.']);
	});

	describe('callback_query webhook handling', () => {
		it('rejects a callback_query request without the correct webhook secret, identically to a message update', async () => {
			const response = await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', 'e', 'KEY1'])), 'wrong-secret');

			expect(response.status).toBe(401);
			expect(await response.text()).toBe('Unauthorized');
			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it('answers with a permission alert and performs no other action for a user outside ALLOWED_USER_IDS', async () => {
			const response = await runWebhook(telegramCallback(999999999, 1, 50, encodeCb(['c', 'e', 'KEY1'])));

			expect(response.status).toBe(200);
			expect(calledMethods()).toEqual(['answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body).toMatchObject({ callback_query_id: 'cbq-1', show_alert: true });
			expect(body.text).toBeTruthy();
		});

		it('answers the callback exactly once with no alert text when a consultar row callback succeeds', async () => {
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row: DOMAINS.equipo.fields.map((_, i) => `value-${i}`) });

			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', 'e', 'KEY1'])));

			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			expect(bodyOf(1)).toEqual({ callback_query_id: 'cbq-1' });
		});

		it('answers with an error alert exactly once and does not crash on malformed callback_data', async () => {
			await runWebhook(telegramCallback(111111111, 1, 50, ''));

			expect(calledMethods()).toEqual(['answerCallbackQuery']);
			expect(bodyOf(0)).toMatchObject({ callback_query_id: 'cbq-1', show_alert: true });
		});

		it('answers with an error alert exactly once for an unknown domain letter', async () => {
			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', 'x', 'KEY1'])));

			expect(calledMethods()).toEqual(['answerCallbackQuery']);
			expect(bodyOf(0)).toMatchObject({ callback_query_id: 'cbq-1', show_alert: true });
		});

		it('answers the callback exactly once with an error alert when a thrown rejection occurs mid-handling', async () => {
			vi.mocked(getGoogleAccessToken).mockRejectedValue(new Error('boom'));
			vi.spyOn(console, 'error').mockImplementation(() => {});

			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', 'e', 'KEY1'])));

			expect(calledMethods()).toEqual(['answerCallbackQuery']);
			expect(bodyOf(0)).toMatchObject({ callback_query_id: 'cbq-1', show_alert: true });
		});

		describe.each<[string, DomainId]>([
			['e', 'equipo'],
			['s', 'servidor'],
			['i', 'impresora'],
		])('consultar row callback for domain letter %s', (letter, domainId) => {
			const domain = DOMAINS[domainId];

			it('opens the consultar card when the row is found', async () => {
				const row = domain.fields.map((_, index) => `value-${index}`);
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row });

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', letter, 'KEY1'])));

				expect(findRowByKey).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }), 'KEY1');
				expect(sentTexts()[0]).toContain(`${domain.fields[1].label}: value-1`);
			});

			it('replies not-found when the row is missing', async () => {
				vi.mocked(findRowByKey).mockResolvedValue(null);

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', letter, 'NOPE'])));

				expect(sentTexts()[0]).toContain('NOPE');
			});
		});
	});
});
