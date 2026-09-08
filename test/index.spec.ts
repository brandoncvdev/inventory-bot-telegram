import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import { getGoogleAccessToken } from '../src/google-auth';
import { findRowByKey, updateCells } from '../src/sheets';
import { DOMAINS, type DomainId } from '../src/domains';

vi.mock('../src/google-auth', () => ({
	getGoogleAccessToken: vi.fn(),
}));

vi.mock('../src/sheets', () => ({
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
	])('%s listar', (alias, domainId) => {
		it(`routes to the ${domainId} domain without fetching a Google access token in this slice`, async () => {
			await runWebhook(telegramUpdate(111111111, 1, alias));

			expect(sentTexts()[0]).toContain(DOMAINS[domainId].label);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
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
});
