import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import { getGoogleAccessToken } from '../src/google-auth';
import { findRowByKey, updateCells } from '../src/sheets';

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
		const response = await runWebhook(telegramUpdate(111111111, 1, '/consultar ABC123'), 'wrong-secret');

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
		await runWebhook(telegramUpdate(999999999, 1, '/consultar ABC123'));

		expect(sentTexts()).toEqual(['No tienes permiso para usar este bot.']);
	});

	it('shows the help text for an unrecognized command', async () => {
		await runWebhook(telegramUpdate(111111111, 1, '/foo'));

		expect(sentTexts()[0]).toContain('Comandos disponibles');
	});

	describe('/consultar', () => {
		it('replies with the row data when the sku is found', async () => {
			vi.mocked(findRowByKey).mockResolvedValue({
				rowNumber: 5,
				row: ['ABC123', 'jperez', '10.0.0.5', 'PC-01', 'Piso 3', 'Sistemas'],
			});

			await runWebhook(telegramUpdate(111111111, 1, '/consultar ABC123'));

			expect(findRowByKey).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'equipo' }), 'ABC123');
			expect(sentTexts()[0]).toContain('No. Control: ABC123');
			expect(sentTexts()[0]).toContain('Usuario: jperez');
		});

		it('replies with a not-found message when the sku does not exist', async () => {
			vi.mocked(findRowByKey).mockResolvedValue(null);

			await runWebhook(telegramUpdate(111111111, 1, '/consultar NOPE'));

			expect(sentTexts()).toEqual(['No encontré el control NOPE.']);
		});
	});

	describe('/editar', () => {
		it('rejects an unrecognized field', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/editar ABC123 color rojo'));

			expect(updateCells).not.toHaveBeenCalled();
			expect(sentTexts()[0]).toContain('no reconocido');
			expect(sentTexts()[0]).toContain('usuario, ip, hostname, direccion, subdireccion');
		});

		it('replies with a not-found message when the sku does not exist', async () => {
			vi.mocked(findRowByKey).mockResolvedValue(null);

			await runWebhook(telegramUpdate(111111111, 1, '/editar NOPE usuario jperez'));

			expect(updateCells).not.toHaveBeenCalled();
			expect(sentTexts()).toEqual(['No encontré el SKU NOPE.']);
		});

		it('updates the matching cell and confirms', async () => {
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row: ['ABC123'] });

			await runWebhook(telegramUpdate(111111111, 1, '/editar ABC123 usuario Juan Perez'));

			expect(updateCells).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'equipo' }), 5, [
				{ fieldId: 'usuario', value: 'Juan Perez' },
			]);
			expect(sentTexts()).toEqual(['Actualicé usuario de ABC123 a "Juan Perez".']);
		});
	});

	it('replies with a generic error message when Google auth fails', async () => {
		vi.mocked(getGoogleAccessToken).mockRejectedValue(new Error('boom'));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await runWebhook(telegramUpdate(111111111, 1, '/consultar ABC123'));

		expect(sentTexts()).toEqual(['Ocurrió un error procesando tu solicitud.']);
	});
});
