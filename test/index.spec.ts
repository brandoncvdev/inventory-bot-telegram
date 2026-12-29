import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';
import { getGoogleAccessToken } from '../src/google-auth';
import { deleteRow, ensureHeader, fetchRows, findRowByKey, findRowsByField, insertRow, updateCells } from '../src/sheets';
import { DOMAINS, keyIndexOf, type DomainId } from '../src/domains';
import { encodeCb } from '../src/telegram';
import { clearFlow, getFlow, putFlow, type FlowState } from '../src/state';
import { logAction } from '../src/audit';
import { loadEquipoAreas } from '../src/areas';
import { EQUIPO_AREAS } from '../src/equipoControl';
import { findAllTonerReadings, findTonerReadingsByIp, logTonerReading } from '../src/toner';
import { addStock, adjustStock, consumeStock, countAvailable, findAllStockUnits } from '../src/stock';
import {
	createCorrectivoReport,
	createLimpiezaReport,
	createTintaReport,
	findAllReports,
	findOpenReportsByIp,
	recordCierre,
	recordEntrega,
	recordInicio,
	recordLevantamiento,
	recordNumeroReporte,
	getReporteRow,
	updateReporteCampo,
} from '../src/reportes';

vi.mock('../src/google-auth', () => ({
	getGoogleAccessToken: vi.fn(),
}));

vi.mock('../src/sheets', () => ({
	fetchRows: vi.fn(),
	findRowByKey: vi.fn(),
	findRowsByField: vi.fn(),
	updateCells: vi.fn(),
	ensureHeader: vi.fn(),
	insertRow: vi.fn(),
	deleteRow: vi.fn(),
}));

vi.mock('../src/audit', () => ({
	logAction: vi.fn(),
}));

vi.mock('../src/areas', async (importOriginal) => ({
	// Only the sheet read is mocked; the message builder stays real.
	...(await importOriginal<typeof import('../src/areas')>()),
	loadEquipoAreas: vi.fn(),
}));

vi.mock('../src/toner', () => ({
	logTonerReading: vi.fn(),
	findTonerReadingsByIp: vi.fn(),
	findAllTonerReadings: vi.fn(),
	// isLowToner is a pure function with its own dedicated tests (toner.spec.ts)
	// -- reuse the real implementation here rather than re-mocking its logic.
	isLowToner: (value: number | 'bien' | 'bajo', threshold = 20) => {
		if (value === 'bajo') return true;
		if (value === 'bien') return false;
		return value < threshold;
	},
}));

vi.mock('../src/state', () => ({
	getFlow: vi.fn(),
	putFlow: vi.fn(),
	clearFlow: vi.fn(),
}));

vi.mock('../src/stock', async (importOriginal) => ({
	// Pure helper (no I/O): use the real implementation over the mocked rows.
	stockForColor: (await importOriginal<typeof import('../src/stock')>()).stockForColor,
	addStock: vi.fn(),
	adjustStock: vi.fn(),
	countAvailable: vi.fn(),
	consumeStock: vi.fn(),
	findAllStockUnits: vi.fn(),
}));

vi.mock('../src/reportes', async (importOriginal) => ({
	// Pure helper (no I/O): use the real implementation.
	isReporteClosed: (await importOriginal<typeof import('../src/reportes')>()).isReporteClosed,
	createTintaReport: vi.fn(),
	createLimpiezaReport: vi.fn(),
	createCorrectivoReport: vi.fn(),
	findOpenReportsByIp: vi.fn(),
	recordLevantamiento: vi.fn(),
	recordEntrega: vi.fn(),
	recordInicio: vi.fn(),
	recordCierre: vi.fn(),
	recordNumeroReporte: vi.fn(),
	findAllReports: vi.fn(),
	getReporteRow: vi.fn(),
	updateReporteCampo: vi.fn(),
}));

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const DEMO_AREAS = { ok: true as const, areas: [...EQUIPO_AREAS] };

const testEnv: Env = {
	GOOGLE_CLIENT_EMAIL: 'test-bot@test-project.iam.gserviceaccount.com',
	GOOGLE_PRIVATE_KEY: 'not-a-real-key',
	TELEGRAM_BOT_TOKEN: 'test-telegram-token',
	ALLOWED_USER_IDS: '111111111,222222222',
	WEBHOOK_SECRET: 'test-webhook-secret',
	SHEET_ID: 'test-sheet-id',
	FLOW_KV: {} as KVNamespace,
};

function telegramUpdate(userId: number, chatId: number, text: string) {
	return { message: { from: { id: userId }, chat: { id: chatId }, text } };
}

function telegramReply(userId: number, chatId: number, text: string, replyToMessageId: number, replyToMessageText?: string) {
	return {
		message: {
			from: { id: userId },
			chat: { id: chatId },
			text,
			reply_to_message: { message_id: replyToMessageId, text: replyToMessageText },
		},
	};
}

const CONSULTAR_HINT: Record<DomainId, string> = {
	equipo: 'el número de control o el nombre de usuario',
	servidor: 'la IP o el último octeto',
	impresora: 'la IP, el último octeto, o el # de control',
	'ip-libre': 'la IP',
};

function consultarPromptTextFor(domain: { id: DomainId }): string {
	return `Escribe ${CONSULTAR_HINT[domain.id]}:`;
}

function telegramCallback(userId: number, chatId: number, messageId: number, data: string, fromExtra: Record<string, unknown> = {}) {
	return {
		callback_query: { id: 'cbq-1', from: { id: userId, ...fromExtra }, message: { chat: { id: chatId }, message_id: messageId }, data },
	};
}

function pendingFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'edit',
		domain: 'equipo',
		key: 'EQ-01',
		fieldId: 'usuario',
		chatId: 1,
		promptMessageId: 501,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingCreateFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'create',
		domain: 'ip-libre',
		key: '',
		chatId: 1,
		promptMessageId: 501,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingTonerIpFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'toner',
		domain: 'impresora',
		key: '',
		tonerStage: 'ip',
		chatId: 1,
		promptMessageId: 501,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingTonerValuesFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'toner',
		domain: 'impresora',
		key: '172.16.1.099',
		tonerStage: 'values',
		tonerTipo: 'B/N',
		chatId: 1,
		promptMessageId: 502,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingDeleteFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'delete',
		domain: 'ip-libre',
		key: '10.0.0.5',
		chatId: 1,
		promptMessageId: 77,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingStockFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'stock',
		domain: 'impresora',
		key: '',
		chatId: 1,
		promptMessageId: 601,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingReporteFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'reporte',
		domain: 'impresora',
		key: '172.16.1.028',
		reporteStage: 'levantamiento',
		reporteRowNumber: 5,
		reporteColor: 'negro',
		chatId: 1,
		promptMessageId: 701,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingReporteCrearFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'reporteCrear',
		domain: 'impresora',
		key: '',
		reporteCrearStage: 'ip',
		chatId: 1,
		promptMessageId: 801,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

function pendingEquipoCrearFlow(overrides: Partial<FlowState> = {}): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'equipoCrear',
		domain: 'equipo',
		key: '',
		equipoCrearStage: 'area',
		chatId: 1,
		promptMessageId: 901,
		createdAt: now,
		expiresAt: now + 300_000,
		...overrides,
	};
}

async function runWebhook(body: unknown, secret: string | undefined = testEnv.WEBHOOK_SECRET, env: Env = testEnv) {
	const request = new IncomingRequest('https://example.com/webhook', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(secret !== undefined ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {}),
		},
		body: JSON.stringify(body),
	});
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

function envWithRoles(allowedUserIds: string): Env {
	return { ...testEnv, ALLOWED_USER_IDS: allowedUserIds };
}

describe('telegram inventory bot webhook', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		vi.mocked(getGoogleAccessToken).mockReset().mockResolvedValue('fake-access-token');
		vi.mocked(fetchRows).mockReset();
		vi.mocked(findRowByKey).mockReset();
		vi.mocked(findRowsByField).mockReset().mockResolvedValue([]);
		vi.mocked(updateCells).mockReset();
		vi.mocked(ensureHeader).mockReset();
		vi.mocked(insertRow).mockReset();
		vi.mocked(deleteRow).mockReset();
		vi.mocked(getFlow).mockReset().mockResolvedValue(null);
		vi.mocked(putFlow).mockReset();
		vi.mocked(clearFlow).mockReset();
		vi.mocked(logAction).mockReset().mockResolvedValue(undefined);
		// No "Áreas" tab by default -> the demo áreas, exactly as before the tab existed.
		vi.mocked(loadEquipoAreas).mockReset().mockResolvedValue(DEMO_AREAS);
		vi.mocked(logTonerReading).mockReset().mockResolvedValue(undefined);
		vi.mocked(findTonerReadingsByIp).mockReset().mockResolvedValue([]);
		vi.mocked(findAllTonerReadings).mockReset().mockResolvedValue([]);
		vi.mocked(addStock).mockReset().mockResolvedValue(undefined);
		vi.mocked(adjustStock).mockReset().mockResolvedValue(false);
		vi.mocked(countAvailable).mockReset().mockResolvedValue({ total: 0, hasAnyRecord: false });
		vi.mocked(consumeStock).mockReset().mockResolvedValue(true);
		vi.mocked(findAllStockUnits).mockReset().mockResolvedValue([]);
		vi.mocked(createTintaReport).mockReset().mockResolvedValue({ rowNumber: 2, row: [] });
		vi.mocked(createLimpiezaReport).mockReset().mockResolvedValue({ rowNumber: 2, row: [] });
		vi.mocked(createCorrectivoReport).mockReset().mockResolvedValue({ rowNumber: 2, row: [] });
		vi.mocked(findOpenReportsByIp).mockReset().mockResolvedValue([]);
		vi.mocked(recordLevantamiento).mockReset().mockResolvedValue(undefined);
		vi.mocked(recordEntrega).mockReset().mockResolvedValue(undefined);
		vi.mocked(recordInicio).mockReset().mockResolvedValue(undefined);
		vi.mocked(recordCierre).mockReset().mockResolvedValue(undefined);
		vi.mocked(recordNumeroReporte).mockReset().mockResolvedValue(true);
		vi.mocked(findAllReports).mockReset().mockResolvedValue([]);
		vi.mocked(getReporteRow).mockReset().mockResolvedValue(undefined);
		vi.mocked(updateReporteCampo).mockReset().mockResolvedValue(null);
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

	const TONER_BN_PROMPT = 'Negro: escribe el % de tóner que marca la impresora (del 0 al 100).\nEjemplo: 80';

	// B/N value step: a Bien/Bajo button message first, then the force_reply prompt last
	// (so the reply box stays open on the prompt).
	function expectBnPrompt() {
		expect(bodyOf(0).reply_markup.inline_keyboard[0]).toEqual([
			{ text: 'Bien', callback_data: encodeCb(['tb', 'bien']) },
			{ text: 'Bajo', callback_data: encodeCb(['tb', 'bajo']) },
		]);
		expect(bodyOf(1).text).toBe(TONER_BN_PROMPT);
		expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
	}

	// sendDocument (unlike every other Telegram call in this file) posts
	// multipart/form-data, not JSON -- bodyOf's JSON.parse would throw on it.
	function documentBodyOf(callIndex: number) {
		const [, init] = fetchSpy.mock.calls[callIndex];
		return (init as RequestInit).body as FormData;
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

	describe('bare control-number lookup (no leading slash, no /ce)', () => {
		it('treats a plain-text message as an equipo control number and consults it directly', async () => {
			const row = DOMAINS.equipo.fields.map((_, index) => (index === keyIndexOf(DOMAINS.equipo) ? 'EQ-01' : `value-${index}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, 'EQ-01'));

			expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'equipo' }));
			const body = bodyOf(0);
			expect(body.text).toContain(`${DOMAINS.equipo.fields[keyIndexOf(DOMAINS.equipo)].label}: EQ-01`);
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: '✏️ Editar', callback_data: encodeCb(['v', 'e', 'EQ-01']) }],
				[{ text: '➕ Ver más', callback_data: encodeCb(['vm', 'e', 'EQ-01']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('still consults the equipo when the open flow is a Borrar confirmation (it waits for a button, not text)', async () => {
			const row = DOMAINS.equipo.fields.map((_, index) => (index === keyIndexOf(DOMAINS.equipo) ? 'EQ-01' : `value-${index}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });
			vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow());

			await runWebhook(telegramUpdate(111111111, 1, 'EQ-01'));

			expect(bodyOf(0).text).toContain(`${DOMAINS.equipo.fields[keyIndexOf(DOMAINS.equipo)].label}: EQ-01`);
		});

		it('still consults the equipo when the open flow already waits for Confirmar', async () => {
			const row = DOMAINS.equipo.fields.map((_, index) => (index === keyIndexOf(DOMAINS.equipo) ? 'EQ-01' : `value-${index}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ value: 'Ana' }));

			await runWebhook(telegramUpdate(111111111, 1, 'EQ-01'));

			expect(putFlow).not.toHaveBeenCalled();
			expect(bodyOf(0).text).toContain(`${DOMAINS.equipo.fields[keyIndexOf(DOMAINS.equipo)].label}: EQ-01`);
		});

		it('takes plain text as the new value when an edit prompt is open', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow());

			await runWebhook(telegramUpdate(111111111, 1, 'Ana'));

			expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'Ana' }));
		});

		it('replies with the not-found message and a Menú button for a control number that does not exist', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramUpdate(111111111, 1, 'NOPE'));

			const body = bodyOf(0);
			expect(body.text).toContain('NOPE');
			expect(body.reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
		});
	});

	it('shows the domain-selector menu buttons (not a text wall) for an unrecognized slash command, e.g. /foo', async () => {
		await runWebhook(telegramUpdate(111111111, 1, '/foo'));

		expect(calledMethods()).toEqual(['sendMessage']);
		expect(bodyOf(0).reply_markup.inline_keyboard[0][0]).toEqual({
			text: '🖥️ Equipo',
			callback_data: encodeCb(['d', 'e']),
			style: 'primary',
		});
		expect(getGoogleAccessToken).not.toHaveBeenCalled();
	});

	describe.each<[string, DomainId]>([
		['/ce', 'equipo'],
		['/cs', 'servidor'],
		['/ci', 'impresora'],
	])('%s consultar', (alias, domainId) => {
		const domain = DOMAINS[domainId];

		it(`routes to the ${domainId} domain and replies with the row data plus an Editar shortcut button when the key is found`, async () => {
			const row = domain.fields.map((_, index) => (index === keyIndexOf(domain) ? 'KEY1' : `value-${index}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, `${alias} KEY1`));

			expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }));
			const body = bodyOf(0);
			expect(body.text).toContain(`${domain.fields[keyIndexOf(domain)].label}: KEY1`);
			expect(body.text).toContain(`${domain.fields[1].label}: value-1`);
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: '✏️ Editar', callback_data: encodeCb(['v', domain.letter, 'KEY1']) }],
				...(domainId === 'equipo' ? [[{ text: '➕ Ver más', callback_data: encodeCb(['vm', 'e', 'KEY1']) }]] : []),
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it(`routes to the ${domainId} domain and replies with a not-found message and a Menú button when the key does not exist`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramUpdate(111111111, 1, `${alias} NOPE`));

			const body = bodyOf(0);
			expect(body.text).toContain('NOPE');
			expect(body.reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
			expect(updateCells).not.toHaveBeenCalled();
		});
	});

	describe('multi-key consultar (comma-separated batch lookup)', () => {
		it('comma-separated keys (e.g. "/ce EQ-01, EQ-02") resolve both -- regression: parts[1] alone would silently drop everything after the first word', async () => {
			const eq1 = ['Juan', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			const eq2 = ['Ana', '10.0.0.2', 'mac2', 'h2', 'd2', 's2', 'EQ-02'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1, eq2] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-01, EQ-02'));

			const body = bodyOf(0);
			expect(body.text).toContain('coincidencias para "EQ-01, EQ-02"');
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: DOMAINS.equipo.listLabel(eq1), callback_data: encodeCb(['c', 'e', 'EQ-01']) }],
				[{ text: DOMAINS.equipo.listLabel(eq2), callback_data: encodeCb(['c', 'e', 'EQ-02']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('a comma with no surrounding spaces works the same way', async () => {
			const eq1 = ['Juan', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			const eq2 = ['Ana', '10.0.0.2', 'mac2', 'h2', 'd2', 's2', 'EQ-02'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1, eq2] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-01,EQ-02'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
			expect(buttons).toContainEqual({ text: DOMAINS.equipo.listLabel(eq1), callback_data: encodeCb(['c', 'e', 'EQ-01']) });
			expect(buttons).toContainEqual({ text: DOMAINS.equipo.listLabel(eq2), callback_data: encodeCb(['c', 'e', 'EQ-02']) });
		});

		it('regression: a plain space (no comma) is NOT a separator -- a multi-word name search still works as one key', async () => {
			const eq1 = ['Juan Perez', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce Juan Perez'));

			expect(bodyOf(0).text).toContain('Usuario: Juan Perez');
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
				[{ text: '✏️ Editar', callback_data: encodeCb(['v', 'e', 'EQ-01']) }],
				[{ text: '➕ Ver más', callback_data: encodeCb(['vm', 'e', 'EQ-01']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('mixes identifier types freely across keys -- name and IP octeto resolving two different equipos', async () => {
			const eq1 = ['Juan Perez', '10.0.0.55', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			const eq2 = ['Ana Gomez', '10.0.0.2', 'mac2', 'h2', 'd2', 's2', 'EQ-02'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1, eq2] });

			// "Juan Perez" resolves by name (eq1), "2" resolves by IP last octet
			// (eq2) -- two completely different resolution tiers, same query.
			await runWebhook(telegramUpdate(111111111, 1, '/ce Juan Perez, 2'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
			expect(buttons).toContainEqual({ text: DOMAINS.equipo.listLabel(eq1), callback_data: encodeCb(['c', 'e', 'EQ-01']) });
			expect(buttons).toContainEqual({ text: DOMAINS.equipo.listLabel(eq2), callback_data: encodeCb(['c', 'e', 'EQ-02']) });
		});

		it('the same equipo matched by two different keys is deduplicated and shown directly as a single card', async () => {
			const eq1 = ['Juan Perez', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-01, 10.0.0.1'));

			const body = bodyOf(0);
			expect(body.text).toContain('Usuario: Juan Perez');
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: '✏️ Editar', callback_data: encodeCb(['v', 'e', 'EQ-01']) }],
				[{ text: '➕ Ver más', callback_data: encodeCb(['vm', 'e', 'EQ-01']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('one key not found alongside one that is: shows that one card, with a note about the missing key', async () => {
			const eq1 = ['Juan Perez', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-01, EQ-99'));

			const body = bodyOf(0);
			expect(body.text).toContain('EQ-99');
			expect(body.text).toContain('Usuario: Juan Perez');
		});

		it('when none of the keys match anything, replies not-found (no pick list, no card)', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-97, EQ-98'));

			const body = bodyOf(0);
			expect(body.text).toContain('EQ-97, EQ-98');
			expect(body.reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
		});

		it('also works through the bare no-slash equipo lookup', async () => {
			const eq1 = ['Juan', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			const eq2 = ['Ana', '10.0.0.2', 'mac2', 'h2', 'd2', 's2', 'EQ-02'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1, eq2] });

			await runWebhook(telegramUpdate(111111111, 1, 'EQ-01, EQ-02'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
			expect(buttons).toContainEqual({ text: DOMAINS.equipo.listLabel(eq1), callback_data: encodeCb(['c', 'e', 'EQ-01']) });
			expect(buttons).toContainEqual({ text: DOMAINS.equipo.listLabel(eq2), callback_data: encodeCb(['c', 'e', 'EQ-02']) });
		});

		it('a single key (the common case) behaves exactly as before -- no pick list just for one match', async () => {
			const eq1 = ['Juan Perez', '10.0.0.1', 'mac1', 'h1', 'd1', 's1', 'EQ-01'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [eq1] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-01'));

			expect(bodyOf(0).text).toContain('Usuario: Juan Perez');
			expect(fetchRows).toHaveBeenCalledTimes(1);
		});
	});

	describe('consultar by name (equipo only, when the exact key lookup misses)', () => {
		it('falls back to a name search and shows the card directly when exactly one match', async () => {
			const row = ['Juan Perez', 'ip', 'mac', 'host', 'dir', 'sub', 'EQ-07'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce Juan'));

			expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'equipo' }));
			const body = bodyOf(0);
			expect(body.text).toContain('Usuario: Juan Perez');
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: '✏️ Editar', callback_data: encodeCb(['v', 'e', 'EQ-07']) }],
				[{ text: '➕ Ver más', callback_data: encodeCb(['vm', 'e', 'EQ-07']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('shows a pick list when the name matches more than one equipo', async () => {
			const matchA = ['Juan Perez', '', '', '', '', '', 'EQ-01'];
			const matchB = ['Juan Gomez', '', '', '', '', '', 'EQ-02'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [matchA, matchB] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce Juan'));

			const body = bodyOf(0);
			expect(body.text).toContain('Juan');
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: DOMAINS.equipo.listLabel(matchA), callback_data: encodeCb(['c', 'e', 'EQ-01']) }],
				[{ text: DOMAINS.equipo.listLabel(matchB), callback_data: encodeCb(['c', 'e', 'EQ-02']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('does not attempt a name search for servidor/impresora (no searchField configured), replying not-found', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramUpdate(111111111, 1, '/cs Juan'));

			const body = bodyOf(0);
			expect(body.text).toContain('Juan');
			expect(body.reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
		});
	});

	describe('consultar/editar by IP or # Control (any domain with those fields, not just the toner flow)', () => {
		it('equipo: an exact IP match resolves even though IP is not the key column', async () => {
			const row = ['Ana', '10.0.0.55', 'mac9', 'PC-09', 'Piso 1', 'RH', 'EQ-09'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce 10.0.0.55'));

			expect(sentTexts()[0]).toContain('Usuario: Ana');
		});

		it('equipo: the last octet of the IP resolves when nothing else matches', async () => {
			const row = ['Ana', '10.0.0.55', 'mac9', 'PC-09', 'Piso 1', 'RH', 'EQ-09'];
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce 55'));

			expect(sentTexts()[0]).toContain('Usuario: Ana');
		});

		it('impresora: /ci resolves by # Control, not just IP', async () => {
			const row = DOMAINS.impresora.fields.map((f) => {
				if (f.id === 'ip') return '172.16.1.099';
				if (f.id === 'no-control') return '1272';
				return 'x';
			});
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/ci 1272'));

			expect(sentTexts()[0]).toContain('IP: 172.16.1.099');
		});

		it('impresora: /ci resolves by the last octet of its IP too', async () => {
			const row = DOMAINS.impresora.fields.map((f) => (f.id === 'ip' ? '172.16.1.099' : 'x'));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/ci 099'));

			expect(sentTexts()[0]).toContain('IP: 172.16.1.099');
		});

		it('impresora: /ei (editar) resolves by # Control too, landing on the field-pick keyboard', async () => {
			const row = DOMAINS.impresora.fields.map((f) => {
				if (f.id === 'ip') return '172.16.1.099';
				if (f.id === 'no-control') return '1272';
				return 'x';
			});
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/ei 1272'));

			const rows = bodyOf(0).reply_markup.inline_keyboard;
			expect(
				rows
					.flat()
					.every((b: { callback_data: string }) => b.callback_data.startsWith('f:i:172.16.1.099:') || b.callback_data === encodeCb(['x'])),
			).toBe(true);
		});

		it('an ambiguous editar match (2+ exact hits) shows a pick list instead of a field-pick keyboard', async () => {
			const matchA = ['Juan', '10.0.0.5', '', '', '', '', 'EQ-01'];
			const matchB = ['Ana', '10.0.0.5', '', '', '', '', 'EQ-02']; // same IP, different equipo -- contrived but exercises the tier
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [matchA, matchB] });

			await runWebhook(telegramUpdate(111111111, 1, '/ee 10.0.0.5'));

			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
				[{ text: DOMAINS.equipo.listLabel(matchA), callback_data: encodeCb(['c', 'e', 'EQ-01']) }],
				[{ text: DOMAINS.equipo.listLabel(matchB), callback_data: encodeCb(['c', 'e', 'EQ-02']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});
	});

	describe.each<[DomainId]>([['equipo'], ['servidor'], ['impresora']])('consultar -> editar shortcut (no slash command)', (domainId) => {
		const domain = DOMAINS[domainId];

		it(`the Editar button on a ${domainId} consultar card opens the field-pick keyboard directly, via editMessageText`, async () => {
			await runWebhook(telegramCallback(111111111, 1, 90, encodeCb(['v', domain.letter, 'KEY1'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.message_id).toBe(90);
			const editableFields = domain.fields.filter((f) => f.editable);
			const rows = body.reply_markup.inline_keyboard;
			const fieldButtons = rows.slice(0, -1).flat();
			expect(fieldButtons.map((b: { text: string }) => b.text)).toEqual(editableFields.map((f) => f.label));
			expect(fieldButtons.every((b: { callback_data: string }) => b.callback_data.startsWith(`f:${domain.letter}:KEY1:`))).toBe(true);
			expect(rows.at(-1)).toEqual([{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }]);
		});
	});

	describe.each<[string, DomainId]>([
		['/ee', 'equipo'],
		['/es', 'servidor'],
		['/ei', 'impresora'],
	])('%s editar entry point', (alias, domainId) => {
		const domain = DOMAINS[domainId];

		it(`shows a field-pick keyboard plus a Cancelar button for ${domainId} when the key is found, with no write`, async () => {
			const row = domain.fields.map((_, i) => (i === keyIndexOf(domain) ? 'KEY1' : `value-${i}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, `${alias} KEY1`));

			expect(updateCells).not.toHaveBeenCalled();
			const editableFields = domain.fields.filter((f) => f.editable);
			const rows = bodyOf(0).reply_markup.inline_keyboard;
			const fieldButtons = rows.slice(0, -1).flat();
			expect(fieldButtons.map((b: { text: string }) => b.text)).toEqual(editableFields.map((f) => f.label));
			expect(fieldButtons.every((b: { callback_data: string }) => b.callback_data.startsWith(`f:${domain.letter}:KEY1:`))).toBe(true);
			expect(rows.at(-1)).toEqual([{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }]);
		});

		it(`replies with a not-found message and a Menú button for ${domainId} when the key does not exist`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramUpdate(111111111, 1, `${alias} NOPE`));

			const body = bodyOf(0);
			expect(body.text).toContain('NOPE');
			expect(body.reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
			expect(updateCells).not.toHaveBeenCalled();
		});
	});

	describe("equipo card's extra columns (H..X) behind Ver más", () => {
		const fields = DOMAINS.equipo.fields;
		const extras = fields.filter((f) => f.extra);
		// Every cell filled with a value traceable to its field id.
		const fullRow = fields.map((f) => (f.id === 'no-control' ? 'EQ-01' : `v-${f.id}`));

		it('the Consultar card shows only the core fields (A..G), never the extras', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [fullRow] });

			await runWebhook(telegramUpdate(111111111, 1, '/ce EQ-01'));

			const text = bodyOf(0).text;
			expect(text).toContain('Usuario: v-usuario');
			expect(text).toContain('No. Control: EQ-01');
			for (const f of extras) expect(text).not.toContain(`v-${f.id}`);
			expect(text.split('\n')).toHaveLength(7);
		});

		it('tapping Ver más (vm) sends the extras as a new message, with a back-to-card row and Menú', async () => {
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row: fullRow });

			await runWebhook(telegramCallback(333333333, 1, 90, encodeCb(['vm', 'e', 'EQ-01'])), undefined, envWithRoles('333333333:viewer'));

			expect(findRowByKey).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, DOMAINS.equipo, 'EQ-01');
			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			const body = bodyOf(0);
			const lines = body.text.split('\n');
			expect(lines[0]).toBe('Equipo EQ-01 — más detalles:');
			expect(lines.slice(2)).toEqual(extras.map((f) => `${f.label}: v-${f.id}`));
			expect(body.text).not.toContain('v-usuario');
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: '◀ Volver', callback_data: encodeCb(['c', 'e', 'EQ-01']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('Ver más renders blank and trailing-missing extras as an empty value (same as the card), never "undefined"', async () => {
			// Blank mid extra (I) and every extra after it missing entirely, as
			// Sheets omits trailing empty cells from a fetched row.
			const shortRow = fullRow.slice(0, 9);
			shortRow[8] = '';
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row: shortRow });

			await runWebhook(telegramCallback(111111111, 1, 90, encodeCb(['vm', 'e', 'EQ-01'])));

			const text = bodyOf(0).text;
			expect(text).not.toContain('undefined');
			expect(text).toContain(`${extras[0].label}: v-${extras[0].id}`);
			expect(text).toContain(`${extras[1].label}: \n`);
			expect(text.endsWith(`${extras.at(-1)!.label}: `)).toBe(true);
		});

		it('Ver más for a No. Control that no longer exists replies not-found with a Menú row', async () => {
			vi.mocked(findRowByKey).mockResolvedValue(null);

			await runWebhook(telegramCallback(111111111, 1, 90, encodeCb(['vm', 'e', 'EQ-404'])));

			expect(bodyOf(0).text).toBe('No encontré equipo con clave "EQ-404".');
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
		});

		it('servidor/impresora cards (no extras) get no Ver más button', async () => {
			const row = DOMAINS.servidor.fields.map((_, i) => (i === 0 ? '10.0.0.1' : `x${i}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

			await runWebhook(telegramUpdate(111111111, 1, '/cs 10.0.0.1'));

			const texts = bodyOf(0)
				.reply_markup.inline_keyboard.flat()
				.map((b: { text: string }) => b.text);
			expect(texts).not.toContain('➕ Ver más');
		});

		it('the Editar field picker never lists the extras (view-only)', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [fullRow] });

			await runWebhook(telegramUpdate(111111111, 1, '/ee EQ-01'));

			const pickerTexts = bodyOf(0)
				.reply_markup.inline_keyboard.flat()
				.map((b: { text: string }) => b.text);
			expect(pickerTexts).toContain('Usuario');
			for (const f of extras) expect(pickerTexts).not.toContain(f.label);
		});

		it('a crafted field-pick callback for an extra field is rejected (not editable)', async () => {
			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['f', 'e', 'EQ-01', 'marca'])));

			expect(putFlow).not.toHaveBeenCalled();
			expect(calledMethods()).toEqual(['answerCallbackQuery']);
		});
	});

	describe('guided edit flow (field pick -> value capture -> confirm)', () => {
		it('field-pick callback sends a force_reply prompt and stores the flow in KV', async () => {
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 501 } }));

			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['f', 'e', 'EQ-01', 'usuario'])));

			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
			expect(putFlow).toHaveBeenCalledWith(
				testEnv.FLOW_KV,
				'111111111',
				expect.objectContaining({ domain: 'equipo', key: 'EQ-01', fieldId: 'usuario', chatId: 1, promptMessageId: 501 }),
			);
		});

		it('overwrites a pending flow when a second field is picked, notifies about the cancelled edit, and the superseded prompt then fails the id check', async () => {
			vi.mocked(getFlow).mockResolvedValueOnce(pendingFlow({ fieldId: 'usuario', promptMessageId: 501 }));
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true }));
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 777 } }));

			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['f', 'e', 'EQ-01', 'ip'])));

			expect(sentTexts()[0]).toContain('Cancelé la edición pendiente de EQ-01.usuario');
			expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ fieldId: 'ip', promptMessageId: 777 }));

			vi.mocked(getFlow).mockResolvedValueOnce(pendingFlow({ fieldId: 'ip', promptMessageId: 777 }));
			fetchSpy.mockClear();
			await runWebhook(telegramReply(111111111, 1, 'valor tardío', 501));
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(updateCells).not.toHaveBeenCalled();
		});

		it('rejects a reply whose reply_to_message.message_id does not match the stored promptMessageId', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ promptMessageId: 501 }));

			await runWebhook(telegramReply(111111111, 1, 'nuevo valor', 999));

			expect(fetchSpy).not.toHaveBeenCalled();
			expect(putFlow).not.toHaveBeenCalled();
			expect(updateCells).not.toHaveBeenCalled();
		});

		it('replies that the edit expired and applies no write when the flow is gone by reply time', async () => {
			vi.mocked(getFlow).mockResolvedValue(null);

			await runWebhook(telegramReply(111111111, 1, 'nuevo valor', 501));

			expect(sentTexts()).toEqual([expect.stringContaining('expiró')]);
			expect(updateCells).not.toHaveBeenCalled();
			expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
		});

		it('captures a matching reply as the new value, shows current -> new with Confirmar/Cancelar, and does not write yet', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ promptMessageId: 501 }));
			vi.mocked(findRowByKey).mockResolvedValue({
				rowNumber: 5,
				row: ['Juan Actual', '10.0.0.1', 'mac1', 'PC-01', 'Piso 3', 'Sistemas', 'EQ-01'],
			});

			await runWebhook(telegramReply(111111111, 1, 'Juan Nuevo', 501));

			expect(updateCells).not.toHaveBeenCalled();
			expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'Juan Nuevo' }));
			expect(bodyOf(0).text).toContain('Juan Actual → Juan Nuevo');
			const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
		});

		it.each(['cancelar', 'Cancelar', ' CANCELAR '])(
			'replying "%s" to the value prompt clears the flow and cancels, without capturing it as the value',
			async (text) => {
				vi.mocked(getFlow).mockResolvedValue(pendingFlow({ promptMessageId: 501 }));

				await runWebhook(telegramReply(111111111, 1, text, 501));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual(['Edición cancelada.']);
				expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
			},
		);

		it('replies that the edit expired and applies no write when Confirmar is tapped after the flow is gone', async () => {
			vi.mocked(getFlow).mockResolvedValue(null);

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			expect(updateCells).not.toHaveBeenCalled();
			expect(bodyOf(0)).toMatchObject({ show_alert: true });
			expect(bodyOf(0).text).toContain('expiró');
		});

		it('clears the flow with no write and replies cancelado when Cancelar is tapped', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ value: 'Juan Nuevo' }));

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['x'])));

			expect(updateCells).not.toHaveBeenCalled();
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(sentTexts()[0]).toContain('ancelad');
		});

		describe('button-limited values (Tipo, Dirección) and IP validation', () => {
			const rowWith = (domainId: DomainId, values: Record<string, string>) =>
				DOMAINS[domainId].fields.map((f) => values[f.id] ?? '');

			it('picking impresora Tipo offers B/N / COLOR buttons instead of a free-text prompt', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 510 } }));

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['f', 'i', '172.16.1.099', 'tipo'])));

				expect(bodyOf(0).text).toBe('Elige el nuevo valor de Tipo para 172.16.1.099:');
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[
						{ text: 'B/N', callback_data: encodeCb(['ev', '0']) },
						{ text: 'COLOR', callback_data: encodeCb(['ev', '1']) },
					],
					[{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }],
				]);
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'edit', fieldId: 'tipo', editChoices: ['B/N', 'COLOR'], promptMessageId: 510 }),
				);
			});

			it('tapping a choice shows the usual current -> new summary with Confirmar/Cancelar', async () => {
				vi.mocked(getFlow).mockResolvedValue(
					pendingFlow({ domain: 'impresora', key: '172.16.1.099', fieldId: 'tipo', editChoices: ['B/N', 'COLOR'] }),
				);
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 3, row: rowWith('impresora', { ip: '172.16.1.099', tipo: 'B/N' }) });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ev', '1'])));

				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'COLOR' }));
				expect(bodyOf(0).text).toBe('Tipo: B/N → COLOR');
				expect(bodyOf(0).reply_markup.inline_keyboard[0].map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
				expect(updateCells).not.toHaveBeenCalled();
			});

			it('a choice tap with no matching edit in progress alerts instead of writing anything', async () => {
				vi.mocked(getFlow).mockResolvedValue(null);

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ev', '0'])));

				expect(putFlow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
			});

			it('a viewer tapping a choice gets an insufficient-role alert', async () => {
				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['ev', '0'])), undefined, envWithRoles('333333333:viewer'));

				expect(putFlow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
			});

			it('a typed Tipo is normalized ("color" -> COLOR) and anything else is rejected', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingFlow({ domain: 'impresora', key: '172.16.1.099', fieldId: 'tipo' }));

				await runWebhook(telegramReply(111111111, 1, ' color ', 501));
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'COLOR' }));

				vi.mocked(putFlow).mockClear();
				fetchSpy.mockClear();
				await runWebhook(telegramReply(111111111, 1, 'rojo', 501));
				expect(sentTexts()[0]).toBe('"rojo" no es un Tipo válido. Elige B/N o COLOR.');
				expect(putFlow).not.toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: expect.anything() }));
			});

			it('picking Dirección offers the existing direcciones (trimmed, deduped, sorted) plus "Escribir otra"', async () => {
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [
						rowWith('equipo', { 'no-control': 'DG-001', direccion: 'Dirección General' }),
						rowWith('equipo', { 'no-control': 'DA-001', direccion: 'Dirección Administrativa ' }),
						rowWith('equipo', { 'no-control': 'DG-002', direccion: 'Dirección General' }),
						rowWith('equipo', { 'no-control': 'X-1', direccion: '' }),
					],
				});

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['f', 'e', 'DG-001', 'direccion'])));

				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[
						{ text: 'Dirección Administrativa', callback_data: encodeCb(['ev', '0']) },
						{ text: 'Dirección General', callback_data: encodeCb(['ev', '1']) },
					],
					[{ text: '✏️ Escribir otra', callback_data: encodeCb(['ew']) }],
					[{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }],
				]);
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ editChoices: ['Dirección Administrativa', 'Dirección General'] }),
				);
			});

			it('"Escribir otra" switches to a free-text prompt for that same edit', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingFlow({ fieldId: 'direccion', editChoices: ['Dirección General'] }));
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 520 } }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ew'])));

				expect(bodyOf(0).text).toBe('Escribe el nuevo valor de Dirección para EQ-01:');
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ promptMessageId: 520 }));
			});

			it('with no direcciones on record yet, Dirección falls back to the free-text prompt', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['f', 'e', 'DG-001', 'direccion'])));

				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
			});

			it('an invalid IP is rejected with an example and asked again; a valid one gets the summary', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingFlow({ fieldId: 'ip' }));
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true }));
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 530 } }));

				await runWebhook(telegramReply(111111111, 1, '172.16.1', 501));

				expect(sentTexts()[0]).toBe('"172.16.1" no es una IP válida. Escribe una IP completa, por ejemplo 172.16.1.50.');
				expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ promptMessageId: 530 }));
				expect(putFlow).not.toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: expect.anything() }));

				vi.mocked(putFlow).mockClear();
				await runWebhook(telegramReply(111111111, 1, ' 172.16.1.50 ', 501));
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '172.16.1.50' }));
			});
		});

		describe.each<[DomainId, number]>([
			['equipo', 1],
			['impresora', 1],
			['servidor', 2],
		])('Confirmar for domain %s', (domainId, expectedCellUpdates) => {
			const domain = DOMAINS[domainId];

			it(`writes ${expectedCellUpdates} cell update(s), re-resolving the row fresh by key (never a cached rowNumber)`, async () => {
				const editableField = domain.fields.find((f) => f.editable && f.id !== domain.autoStamp?.fieldId)!;
				vi.mocked(getFlow).mockResolvedValue(
					pendingFlow({ domain: domainId, key: 'KEY1', fieldId: editableField.id, value: 'nuevo valor' }),
				);
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 9, row: domain.fields.map(() => 'x') });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(findRowByKey).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }), 'KEY1');
				const updates = vi.mocked(updateCells).mock.calls[0][4];
				expect(updates).toHaveLength(expectedCellUpdates);
				expect(updates[0]).toEqual({ fieldId: editableField.id, value: 'nuevo valor' });
				if (domain.autoStamp) {
					expect(updates[1]).toEqual({ fieldId: domain.autoStamp.fieldId, value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
				}
				expect(updateCells).toHaveBeenCalledWith(
					'fake-access-token',
					testEnv.SHEET_ID,
					expect.objectContaining({ id: domainId }),
					9,
					updates,
				);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			});
		});

		it('produces exactly one cell update for servidor when the edited field is ultima-actualizacion itself', async () => {
			const domain = DOMAINS.servidor;
			vi.mocked(getFlow).mockResolvedValue(
				pendingFlow({ domain: 'servidor', key: 'KEY1', fieldId: 'ultima-actualizacion', value: '2026-01-01' }),
			);
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 9, row: domain.fields.map(() => 'x') });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			const updates = vi.mocked(updateCells).mock.calls[0][4];
			expect(updates).toEqual([{ fieldId: 'ultima-actualizacion', value: '2026-01-01' }]);
		});
	});

	// equipo's /le opens a Dirección picker first (see 'Equipo Listar by
	// Dirección' below); its unfiltered "Todas" pages are the same
	// buildListarPage output these generic tests cover for the other domains.
	describe.each<[string, DomainId]>([
		['/ls', 'servidor'],
		['/li', 'impresora'],
		['/lf', 'ip-libre'],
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
			expect(keyboardRows).toHaveLength(12);
			expect(keyboardRows[0][0].text).toBe(domain.listLabel(rowsFor(12)[0]));
			const navRow = keyboardRows.at(-2);
			expect(navRow.some((b: { text: string }) => b.text === '◀')).toBe(false);
			expect(navRow.some((b: { text: string }) => b.text === '▶')).toBe(true);
			// The page-indicator button is gone — "página 1 de 2" already lives in
			// the message text above, so it no longer crowds the nav row.
			expect(navRow.some((b: { text: string }) => b.text.includes('página'))).toBe(false);
			expect(keyboardRows.at(-1)).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
		});

		it(`advances to page 2 for ${domainId} via editMessageText (not a new message) when the ▶ callback fires`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(12) });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '2'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.message_id).toBe(77);
			expect(body.text).toContain('página 2 de 2');
			const navRow = body.reply_markup.inline_keyboard.at(-2);
			expect(navRow.some((b: { text: string }) => b.text === '◀')).toBe(true);
			expect(navRow.some((b: { text: string }) => b.text === '▶')).toBe(false);
		});

		it(`goes back to page 1 for ${domainId} via editMessageText when the ◀ callback fires`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(12) });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '1'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toContain('página 1 de 2');
		});

		it(`regression: with a single page (${domainId}, 3 records) the nav row is omitted entirely, not sent as an empty row`, async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(3) });

			await runWebhook(telegramUpdate(111111111, 1, alias));

			const rows = bodyOf(0).reply_markup.inline_keyboard;
			expect(rows.every((row: unknown[]) => row.length > 0)).toBe(true);
			expect(rows.at(-1)).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
		});

		describe(`${domainId} with many pages (55 records, 6 pages)`, () => {
			it('hides ⏮ on page 1 (nothing before it) but still shows ⏭ (▶ alone would take 5 taps to reach page 6)', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(55) });

				await runWebhook(telegramUpdate(111111111, 1, alias));

				const navRow = bodyOf(0).reply_markup.inline_keyboard.at(-2);
				expect(navRow.some((b: { text: string }) => b.text === '⏮')).toBe(false);
				expect(navRow.some((b: { text: string }) => b.text === '⏭')).toBe(true);
			});

			it('shows both ⏮ and ⏭ on a middle page, jumping straight to page 1/6', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(55) });

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '3'])));

				const navRow = bodyOf(0).reply_markup.inline_keyboard.at(-2);
				expect(navRow.find((b: { text: string }) => b.text === '⏮')).toEqual({
					text: '⏮',
					callback_data: encodeCb(['l', domain.letter, '1']),
				});
				expect(navRow.find((b: { text: string }) => b.text === '⏭')).toEqual({
					text: '⏭',
					callback_data: encodeCb(['l', domain.letter, '6']),
				});
			});

			it('hides ⏮ on page 2 (◀ alone already reaches page 1) and ⏭ on page 5 (▶ alone already reaches page 6)', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(55) });

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '2'])));
				expect(
					bodyOf(0)
						.reply_markup.inline_keyboard.at(-2)
						.some((b: { text: string }) => b.text === '⏮'),
				).toBe(false);

				fetchSpy.mockClear();
				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '5'])));
				expect(
					bodyOf(0)
						.reply_markup.inline_keyboard.at(-2)
						.some((b: { text: string }) => b.text === '⏭'),
				).toBe(false);
			});

			it('the ⏮ callback jumps straight to page 1, via editMessageText', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(55) });

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '1'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toContain('página 1 de 6');
			});

			it('the ⏭ callback jumps straight to the last page, via editMessageText', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: rowsFor(55) });

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', domain.letter, '6'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toContain('página 6 de 6');
			});
		});
	});

	describe('Equipo Listar by Dirección (picker first, then the filtered paginated list)', () => {
		const direccionIndex = DOMAINS.equipo.fields.findIndex((f) => f.id === 'direccion');
		const noControlIndex = keyIndexOf(DOMAINS.equipo);

		function equipoRow(i: number, direccion: string) {
			const row = DOMAINS.equipo.fields.map(() => '');
			row[0] = `usuario-${i}`;
			row[1] = `10.0.0.${i}`;
			row[direccionIndex] = direccion;
			row[noControlIndex] = `EQ-${i}`;
			return row;
		}

		// Distinct sorted (locale 'es'): 'Administración' < 'Dirección General de Tecnologías de la Información y Comunicaciones' < 'Óptica' < 'Sistemas'
		const LONG = 'Dirección General de Tecnologías de la Información y Comunicaciones';
		const rows = [
			equipoRow(1, 'Sistemas'),
			equipoRow(2, 'Administración'),
			equipoRow(3, LONG),
			equipoRow(4, ''),
			equipoRow(5, 'Sistemas'),
			equipoRow(6, '  Óptica  '),
		];

		it('/le shows a picker of distinct non-blank direcciones (sorted, es) plus Todas and (Sin dirección), not the list', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramUpdate(111111111, 1, '/le'));

			expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'equipo' }));
			expect(calledMethods()).toEqual(['sendMessage']);
			expect(bodyOf(0).text).toBe('Elige una dirección:');
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
				[{ text: 'Todas', callback_data: encodeCb(['l', 'e', '1']) }],
				[{ text: 'Administración', callback_data: encodeCb(['l', 'e', '1', '0']) }],
				[{ text: LONG, callback_data: encodeCb(['l', 'e', '1', '1']) }],
				[{ text: 'Óptica', callback_data: encodeCb(['l', 'e', '1', '2']) }],
				[{ text: 'Sistemas', callback_data: encodeCb(['l', 'e', '1', '3']) }],
				[{ text: '(Sin dirección)', callback_data: encodeCb(['l', 'e', '1', '-']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
		});

		it('omits "(Sin dirección)" when every row has a dirección', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [equipoRow(1, 'Sistemas')] });

			await runWebhook(telegramUpdate(111111111, 1, '/le'));

			const texts = bodyOf(0)
				.reply_markup.inline_keyboard.flat()
				.map((b: { text: string }) => b.text);
			expect(texts).toEqual(['Todas', 'Sistemas', '◀ Menú']);
		});

		it('tapping Listar in the action selector also opens the picker (via editMessageText)', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/le'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toBe('Elige una dirección:');
		});

		it('tapping a dirección shows only its equipos, with the dirección in the header and a back-to-picker row', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '1', '3'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.text).toBe('Equipo — Sistemas — página 1 de 1');
			const keyboardRows = body.reply_markup.inline_keyboard;
			expect(keyboardRows.slice(0, -2).map((r: { callback_data: string }[]) => r[0].callback_data)).toEqual([
				encodeCb(['c', 'e', 'EQ-1']),
				encodeCb(['c', 'e', 'EQ-5']),
			]);
			expect(keyboardRows.at(-2)).toEqual([{ text: '◀ Direcciones', callback_data: encodeCb(['lp', 'e']) }]);
			expect(keyboardRows.at(-1)).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
		});

		it('a padded dirección cell still matches its trimmed picker entry', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '1', '2'])));

			const keyboardRows = bodyOf(0).reply_markup.inline_keyboard;
			expect(keyboardRows[0][0].callback_data).toBe(encodeCb(['c', 'e', 'EQ-6']));
			expect(keyboardRows).toHaveLength(3);
		});

		it('"(Sin dirección)" lists only the rows with a blank dirección', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '1', '-'])));

			const body = bodyOf(0);
			expect(body.text).toBe('Equipo — (Sin dirección) — página 1 de 1');
			expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe(encodeCb(['c', 'e', 'EQ-4']));
			expect(body.reply_markup.inline_keyboard).toHaveLength(3);
		});

		it('"Todas" keeps the unfiltered listing (no back-to-picker filter token in nav)', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '1'])));

			expect(bodyOf(0).text).toBe('Equipo — página 1 de 1');
			const keyboardRows = bodyOf(0).reply_markup.inline_keyboard;
			expect(keyboardRows.slice(0, -1)).toHaveLength(6);
			expect(keyboardRows.flat().some((b: { callback_data: string }) => b.callback_data === encodeCb(['lp', 'e']))).toBe(false);
		});

		it('pagination preserves the filter token in ◀/▶/⏮/⏭ callbacks', async () => {
			const many = Array.from({ length: 35 }, (_, i) => equipoRow(i, i % 2 === 0 ? 'Sistemas' : 'Administración'));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: many });

			// 'Sistemas' is index 1 (after 'Administración'); 18 rows -> 2 pages.
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '1', '1'])));

			const body = bodyOf(0);
			expect(body.text).toBe('Equipo — Sistemas — página 1 de 2');
			const navRow = body.reply_markup.inline_keyboard.at(-3);
			expect(navRow).toEqual([{ text: '▶', callback_data: encodeCb(['l', 'e', '2', '1']) }]);

			fetchSpy.mockClear();
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '2', '1'])));
			expect(bodyOf(0).text).toBe('Equipo — Sistemas — página 2 de 2');
			expect(bodyOf(0).reply_markup.inline_keyboard.slice(0, -3)).toHaveLength(8);
		});

		it('"◀ Direcciones" (lp) re-opens the picker via editMessageText', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['lp', 'e'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toBe('Elige una dirección:');
		});

		it('a stale index (dirección list changed since the picker was shown) re-shows the picker instead of a wrong list', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['l', 'e', '1', '9'])));

			expect(bodyOf(0).text).toBe('Esa dirección ya no está en la lista. Elige una dirección:');
		});

		it('other domains keep listing directly (no picker)', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramUpdate(111111111, 1, '/ls'));

			expect(bodyOf(0).text).toBe('No hay registros de servidor.');
		});
	});

	describe('Crear ip-libre', () => {
		it('/nf sends a force_reply prompt and stores a create-kind flow', async () => {
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 501 } }));

			await runWebhook(telegramUpdate(111111111, 1, '/nf'));

			expect(calledMethods()).toEqual(['sendMessage']);
			expect(bodyOf(0).text).toBe('Escribe la nueva IP libre:');
			expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
			expect(putFlow).toHaveBeenCalledWith(
				testEnv.FLOW_KV,
				'111111111',
				expect.objectContaining({ kind: 'create', domain: 'ip-libre', promptMessageId: 501 }),
			);
		});

		it('tapping "Crear" in the ip-libre action selector sends the same force_reply prompt, fetching no token', async () => {
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 501 } }));

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/nf'])));

			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toBe('Escribe la nueva IP libre:');
			expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ kind: 'create' }));
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('replying "cancelar" to the prompt clears the flow and cancels, without checking for duplicates', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow());

			await runWebhook(telegramReply(111111111, 1, 'cancelar', 501));

			expect(fetchRows).not.toHaveBeenCalled();
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(sentTexts()).toEqual(['Creación cancelada.']);
		});

		it('rejects a duplicate IP (exact match against column A) with an error, no confirm step, no write', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow());
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['10.0.0.5', '2026-01-01']] });

			await runWebhook(telegramReply(111111111, 1, '10.0.0.5', 501));

			expect(sentTexts()[0]).toContain('10.0.0.5');
			expect(sentTexts()[0]).toContain('ya existe');
			expect(putFlow).not.toHaveBeenCalled();
			expect(insertRow).not.toHaveBeenCalled();
		});

		it('rejects a value that is not a valid IPv4 address with a clear error, no confirm step, no write', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow());
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramReply(111111111, 1, 'not-an-ip', 501));

			expect(sentTexts()[0]).toContain('not-an-ip');
			expect(putFlow).not.toHaveBeenCalled();
			expect(insertRow).not.toHaveBeenCalled();
		});

		it('a valid, non-duplicate IP shows a Confirmar/Cancelar prompt and does not write yet', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow());
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['10.0.0.5', '2026-01-01']] });

			await runWebhook(telegramReply(111111111, 1, '10.0.0.12', 501));

			expect(insertRow).not.toHaveBeenCalled();
			expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '10.0.0.12' }));
			expect(bodyOf(0).text).toBe('¿Agregar "10.0.0.12" a IPs libres?');
			const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
		});

		it('Confirmar inserts the new row at the correct ascending-sorted numeric position and auto-stamps the date', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow({ value: '10.0.0.10' }));
			vi.mocked(fetchRows).mockResolvedValue({
				header: [],
				rows: [
					['10.0.0.5', '2026-01-01'],
					['10.0.0.9', '2026-01-01'],
					['10.0.0.20', '2026-01-01'],
				],
			});

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			expect(insertRow).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'ip-libre' }), 4, [
				'10.0.0.10',
				expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
			]);
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(sentTexts()[0]).toContain('10.0.0.10');
			// Flow-closing messages offer a ◀ Menú button so the user doesn't
			// have to type /menu manually.
			expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
		});

		describe('FECHA stamp time zone', () => {
			// 03:30 UTC on Mar 10 is still Mar 9 in Mexico City (UTC-6).
			const NOW = new Date('2026-03-10T03:30:00Z');

			beforeEach(() => {
				vi.useFakeTimers({ toFake: ['Date'] });
				vi.setSystemTime(NOW);
				vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow({ value: '10.0.0.10' }));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });
			});

			afterEach(() => {
				vi.useRealTimers();
			});

			it.each<[string, string | undefined, string]>([
				['no TIMEZONE (default America/Mexico_City)', undefined, '2026-03-09'],
				['TIMEZONE=UTC', 'UTC', '2026-03-10'],
				['an invalid TIMEZONE (falls back to the default)', 'Nope/Nowhere', '2026-03-09'],
			])('with %s the auto-stamped date follows it', async (_label, timezone, expected) => {
				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])), undefined, { ...testEnv, TIMEZONE: timezone });

				expect(vi.mocked(insertRow).mock.calls[0][4]).toEqual(['10.0.0.10', expected]);
			});
		});

		it('Confirmar inserts at index 0 (row 2) when the new IP is the new minimum', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow({ value: '10.0.0.1' }));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['10.0.0.5', '2026-01-01']] });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			expect(insertRow).toHaveBeenCalledWith(
				'fake-access-token',
				testEnv.SHEET_ID,
				expect.objectContaining({ id: 'ip-libre' }),
				2,
				expect.arrayContaining(['10.0.0.1']),
			);
		});

		it('Cancelar clears the flow, writes nothing, and confirms cancellation', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow({ value: '10.0.0.12' }));

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['x'])));

			expect(insertRow).not.toHaveBeenCalled();
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(sentTexts()[0]).toBe('Creación cancelada.');
		});
	});

	describe('Crear equipo (Área picker -> auto No. Control -> Usuario -> IP picker from IPs Libres -> Confirmar)', () => {
		const AREA_PROMPT = 'Elige el área del nuevo equipo:';
		const USUARIO_PROMPT = 'Escribe el Usuario del nuevo equipo:';
		const EXPIRED = 'La edición expiró, vuelve a empezar.';

		function equipoRow(values: Partial<Record<string, string>>): string[] {
			return DOMAINS.equipo.fields.map((f) => values[f.id] ?? '');
		}

		function freeIpRows(ips: string[]) {
			return { header: [], rows: ips.map((ip) => [ip, '2026-01-01']) };
		}

		function mockFetchRowsByDomain(byDomain: Partial<Record<DomainId, string[][]>>) {
			vi.mocked(fetchRows).mockImplementation(async (_token, _sheet, domain) => ({ header: [], rows: byDomain[domain.id] ?? [] }));
		}

		const EXPECTED_AREA_ROWS = [
			[{ text: 'DA — Administrativa', callback_data: encodeCb(['ea', 'DA']) }],
			[{ text: 'DG — General', callback_data: encodeCb(['ea', 'DG']) }],
			[{ text: 'DJ — Jurídico', callback_data: encodeCb(['ea', 'DJ']) }],
			[{ text: 'DPL — Planeación', callback_data: encodeCb(['ea', 'DPL']) }],
			[{ text: 'DOPS — Operaciones y Soporte', callback_data: encodeCb(['ea', 'DOPS']) }],
			[{ text: 'DPF — Presupuesto y Finanzas', callback_data: encodeCb(['ea', 'DPF']) }],
			[{ text: 'DTIC — Tecnologías de la Información', callback_data: encodeCb(['ea', 'DTIC']) }],
			[{ text: 'VIS — Visitante', callback_data: encodeCb(['ea', 'VIS']) }],
			[{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }],
			[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
		];

		it('/ne sends the Área picker (one ["ea", prefix] button per row) and stores an equipoCrear flow at stage area', async () => {
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 901 } }));

			await runWebhook(telegramUpdate(111111111, 1, '/ne'));

			expect(calledMethods()).toEqual(['sendMessage']);
			expect(bodyOf(0).text).toBe(AREA_PROMPT);
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual(EXPECTED_AREA_ROWS);
			expect(fetchRows).not.toHaveBeenCalled();
			expect(putFlow).toHaveBeenCalledWith(
				testEnv.FLOW_KV,
				'111111111',
				expect.objectContaining({ kind: 'equipoCrear', domain: 'equipo', equipoCrearStage: 'area', promptMessageId: 901 }),
			);
		});

		it('tapping "Crear" in the equipo action selector sends the same Área picker (not the IP libre prompt)', async () => {
			fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 901 } }));

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/ne'])));

			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toBe(AREA_PROMPT);
			expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ kind: 'equipoCrear' }));
		});

		it('a viewer typing /ne gets the insufficient-role message and no flow is stored', async () => {
			await runWebhook(telegramUpdate(333333333, 1, '/ne'), undefined, envWithRoles('333333333:viewer'));

			expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
			expect(putFlow).not.toHaveBeenCalled();
		});

		it('a viewer tapping ["a", "/ne"] gets the insufficient-role alert and no flow is stored', async () => {
			await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['a', '/ne'])), undefined, envWithRoles('333333333:viewer'));

			expect(calledMethods()).toEqual(['answerCallbackQuery']);
			expect(bodyOf(0).text).toBe('No tienes permiso para esa acción.');
			expect(putFlow).not.toHaveBeenCalled();
		});

		describe('áreas from the "Áreas" tab', () => {
			const SHEET_AREAS = [
				{ prefix: 'ADM', name: 'Dirección de Ejemplo', short: 'Ejemplo' },
				{ prefix: 'OPS', name: 'Operaciones Demo', short: 'Operaciones' },
			];
			const TAB_ERROR = 'la fila 3 no tiene NOMBRE';
			const TAB_ERROR_MESSAGE = `La pestaña "Áreas" tiene un problema: ${TAB_ERROR}. Corrígela en la hoja y vuelve a intentar.`;

			function useSheetAreas() {
				vi.mocked(loadEquipoAreas).mockResolvedValue({ ok: true, areas: SHEET_AREAS });
			}

			function useBrokenTab() {
				vi.mocked(loadEquipoAreas).mockResolvedValue({ ok: false, error: TAB_ERROR });
			}

			it('/ne builds the picker from the tab, in row order ("PREFIJO — ETIQUETA")', async () => {
				useSheetAreas();
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 901 } }));

				await runWebhook(telegramUpdate(111111111, 1, '/ne'));

				expect(loadEquipoAreas).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID);
				expect(bodyOf(0).text).toBe(AREA_PROMPT);
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[{ text: 'ADM — Ejemplo', callback_data: encodeCb(['ea', 'ADM']) }],
					[{ text: 'OPS — Operaciones', callback_data: encodeCb(['ea', 'OPS']) }],
					[{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }],
					[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
				]);
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ equipoCrearStage: 'area' }));
			});

			it('tapping a tab área numbers the No. Control from its PREFIJO (MAX+1)', async () => {
				useSheetAreas();
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());
				mockFetchRowsByDomain({ equipo: [equipoRow({ 'no-control': 'ADM-007' }), equipoRow({ 'no-control': 'OPS-020' })] });

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'ADM'])));

				expect(bodyOf(0).text).toBe(`No. Control asignado: ADM-008\n${USUARIO_PROMPT}`);
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ key: 'ADM-008', equipoCrearArea: 'ADM', equipoCrearStage: 'usuario' }),
				);
			});

			it('a demo prefix that is not in the tab is rejected as expired', async () => {
				useSheetAreas();
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'DPF'])));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe(EXPIRED);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it("the summary and the written row use the tab's NOMBRE as the DIRECCION fallback", async () => {
				useSheetAreas();
				const flow = pendingEquipoCrearFlow({
					key: 'OPS-001',
					equipoCrearArea: 'OPS',
					equipoCrearStage: 'ip',
					equipoCrearUsuario: 'Juan',
					promptMessageId: 903,
				});
				vi.mocked(getFlow).mockResolvedValue(flow);
				mockFetchRowsByDomain({ equipo: [] });

				await runWebhook(telegramCallback(111111111, 1, 903, encodeCb(['ei', '10.0.0.5'])));

				expect(bodyOf(0).text).toContain('Área: OPS — Operaciones Demo\nDirección: Operaciones Demo\nNo. Control: OPS-001');

				vi.mocked(getFlow).mockResolvedValue({ ...flow, value: '10.0.0.5' });
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 4, row: ['10.0.0.5', '2026-01-01'] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				const values = vi.mocked(insertRow).mock.calls[0][4];
				expect(values[4]).toBe('Operaciones Demo');
				expect(values[6]).toBe('OPS-001');
			});

			it('a broken tab at /ne explains the problem and starts no flow (no demo fallback)', async () => {
				useBrokenTab();

				await runWebhook(telegramUpdate(111111111, 1, '/ne'));

				expect(sentTexts()).toEqual([TAB_ERROR_MESSAGE]);
				expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a broken tab at the área tap explains the problem and ends the flow', async () => {
				useBrokenTab();
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'DPF'])));

				expect(sentTexts()[0]).toBe(TAB_ERROR_MESSAGE);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
				expect(fetchRows).not.toHaveBeenCalled();
			});

			it('a broken tab at the IP pick explains the problem and ends the flow', async () => {
				useBrokenTab();
				vi.mocked(getFlow).mockResolvedValue(
					pendingEquipoCrearFlow({ key: 'DPF-021', equipoCrearArea: 'DPF', equipoCrearStage: 'ip', equipoCrearUsuario: 'Juan' }),
				);

				await runWebhook(telegramCallback(111111111, 1, 903, encodeCb(['ei', '10.0.0.5'])));

				expect(sentTexts()[0]).toBe(TAB_ERROR_MESSAGE);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a broken tab at Confirmar explains the problem, ends the flow and writes nothing', async () => {
				useBrokenTab();
				vi.mocked(getFlow).mockResolvedValue(
					pendingEquipoCrearFlow({
						key: 'DPF-021',
						equipoCrearArea: 'DPF',
						equipoCrearStage: 'ip',
						equipoCrearUsuario: 'Juan',
						value: '10.0.0.5',
					}),
				);
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 4, row: ['10.0.0.5', '2026-01-01'] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				expect(sentTexts()[0]).toBe(TAB_ERROR_MESSAGE);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(insertRow).not.toHaveBeenCalled();
				expect(deleteRow).not.toHaveBeenCalled();
				expect(logAction).not.toHaveBeenCalled();
			});
		});

		describe('Área step', () => {
			it('tapping an área computes MAX+1 for its prefix, shows it, and sends the Usuario force_reply prompt', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());
				mockFetchRowsByDomain({
					equipo: [
						equipoRow({ 'no-control': 'DPF-001' }),
						equipoRow({ 'no-control': 'DPF-020' }),
						equipoRow({ 'no-control': 'DPF-005' }),
						equipoRow({ 'no-control': 'DPL-030' }),
					],
				});
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 902 } }));

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'DPF'])));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, DOMAINS.equipo);
				expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toBe(`No. Control asignado: DPF-021\n${USUARIO_PROMPT}`);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({
						kind: 'equipoCrear',
						key: 'DPF-021',
						equipoCrearArea: 'DPF',
						equipoCrearStage: 'usuario',
						promptMessageId: 902,
					}),
				);
			});

			it('the first equipo ever for a prefix gets NNN = 001', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());
				mockFetchRowsByDomain({ equipo: [equipoRow({ 'no-control': 'DA-004' })] });

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'VIS'])));

				expect(bodyOf(0).text).toContain('No. Control asignado: VIS-001');
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ key: 'VIS-001', equipoCrearArea: 'VIS' }),
				);
			});

			it('an unknown prefix answers with the expired alert and stores nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'XX'])));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe(EXPIRED);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it.each<[string, FlowState | null]>([
				['no flow pending', null],
				[
					'a flow already past the área step',
					pendingEquipoCrearFlow({ key: 'DPF-021', equipoCrearArea: 'DPF', equipoCrearStage: 'usuario' }),
				],
			])('tapping an área with %s answers with the expired alert and stores nothing', async (_label, flow) => {
				vi.mocked(getFlow).mockResolvedValue(flow);

				await runWebhook(telegramCallback(111111111, 1, 901, encodeCb(['ea', 'DPF'])));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe(EXPIRED);
				expect(fetchRows).not.toHaveBeenCalled();
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a viewer tapping an área gets the insufficient-role alert and stores nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());

				await runWebhook(telegramCallback(333333333, 1, 901, encodeCb(['ea', 'DPF'])), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe('No tienes permiso para esa acción.');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a typed reply to the Área picker is pointed back at the buttons, flow kept', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());

				await runWebhook(telegramReply(111111111, 1, 'DPF', 901));

				expect(sentTexts()).toEqual(['Elige el área con los botones.']);
				expect(putFlow).not.toHaveBeenCalled();
				expect(clearFlow).not.toHaveBeenCalled();
			});

			it('replying "cancelar" clears the flow and says "Creación cancelada."', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingEquipoCrearFlow());

				await runWebhook(telegramReply(111111111, 1, 'cancelar', 901));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()).toEqual(['Creación cancelada.']);
			});
		});

		describe('Usuario step', () => {
			const usuarioFlow = () =>
				pendingEquipoCrearFlow({ key: 'DPF-021', equipoCrearArea: 'DPF', equipoCrearStage: 'usuario', promptMessageId: 902 });

			it('rejects an empty Usuario, keeps the flow', async () => {
				vi.mocked(getFlow).mockResolvedValue(usuarioFlow());

				await runWebhook(telegramReply(111111111, 1, '  ', 902));

				expect(sentTexts()).toEqual(['Escribe el Usuario del nuevo equipo.']);
				expect(fetchRows).not.toHaveBeenCalled();
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a viewer replying to the prompt is rejected with no lookup (defense in depth)', async () => {
				vi.mocked(getFlow).mockResolvedValue(usuarioFlow());

				await runWebhook(telegramReply(333333333, 1, 'Juan', 902), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
				expect(fetchRows).not.toHaveBeenCalled();
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('shows the free IPs as buttons (callback ["ei", ip]) and advances the flow to stage ip carrying the usuario', async () => {
				vi.mocked(getFlow).mockResolvedValue(usuarioFlow());
				mockFetchRowsByDomain({ 'ip-libre': freeIpRows(['10.0.0.5', '10.0.0.9']).rows });
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 903 } }));

				await runWebhook(telegramReply(111111111, 1, ' Juan Pérez ', 902));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, DOMAINS['ip-libre']);
				expect(bodyOf(0).text).toContain('DPF-021');
				expect(bodyOf(0).text).toContain('Juan Pérez');
				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['10.0.0.5', '10.0.0.9', '❌ Cancelar', '◀ Menú']);
				expect(buttons[0].callback_data).toBe(encodeCb(['ei', '10.0.0.5']));
				expect(buttons[2].callback_data).toBe(encodeCb(['x']));
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({
						kind: 'equipoCrear',
						key: 'DPF-021',
						equipoCrearArea: 'DPF',
						equipoCrearStage: 'ip',
						equipoCrearUsuario: 'Juan Pérez',
						promptMessageId: 903,
					}),
				);
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.not.objectContaining({ value: expect.anything() }));
			});

			it('with no free IPs, says so, clears the flow and shows no picker', async () => {
				vi.mocked(getFlow).mockResolvedValue(usuarioFlow());
				mockFetchRowsByDomain({ 'ip-libre': [] });

				await runWebhook(telegramReply(111111111, 1, 'Juan', 902));

				expect(sentTexts()[0]).toContain('No hay IPs libres');
				expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('paginates a long free-IP list (10 per page) with a ▶ button carrying ["ep", page]', async () => {
				vi.mocked(getFlow).mockResolvedValue(usuarioFlow());
				const ips = Array.from({ length: 12 }, (_, i) => `10.0.0.${i + 1}`);
				mockFetchRowsByDomain({ 'ip-libre': freeIpRows(ips).rows });

				await runWebhook(telegramReply(111111111, 1, 'Juan', 902));

				const rows = bodyOf(0).reply_markup.inline_keyboard;
				const ipButtons = rows.flat().filter((b: { callback_data: string }) => b.callback_data.startsWith('ei'));
				expect(ipButtons).toHaveLength(10);
				expect(rows.flat()).toContainEqual({ text: '▶', callback_data: encodeCb(['ep', '2']) });
				expect(bodyOf(0).text).toContain('página 1 de 2');
			});

			it('tapping ▶ edits the picker in place with the next page of IPs', async () => {
				vi.mocked(getFlow).mockResolvedValue(
					pendingEquipoCrearFlow({ key: 'DPF-021', equipoCrearArea: 'DPF', equipoCrearStage: 'ip', equipoCrearUsuario: 'Juan' }),
				);
				const ips = Array.from({ length: 12 }, (_, i) => `10.0.0.${i + 1}`);
				mockFetchRowsByDomain({ 'ip-libre': freeIpRows(ips).rows });

				await runWebhook(telegramCallback(111111111, 1, 903, encodeCb(['ep', '2'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).message_id).toBe(903);
				const ipButtons = bodyOf(0)
					.reply_markup.inline_keyboard.flat()
					.filter((b: { callback_data: string }) => b.callback_data.startsWith('ei'));
				expect(ipButtons.map((b: { text: string }) => b.text)).toEqual(['10.0.0.11', '10.0.0.12']);
				expect(bodyOf(0).text).toContain('página 2 de 2');
			});
		});

		describe('IP pick', () => {
			const ipFlow = () =>
				pendingEquipoCrearFlow({
					key: 'DPF-021',
					equipoCrearArea: 'DPF',
					equipoCrearStage: 'ip',
					equipoCrearUsuario: 'Juan',
					promptMessageId: 903,
				});

			it('tapping an IP stores it and shows a summary (Área, Dirección, No. Control, Usuario, IP) with Confirmar/Cancelar', async () => {
				vi.mocked(getFlow).mockResolvedValue(ipFlow());
				mockFetchRowsByDomain({ equipo: [equipoRow({ direccion: 'DPYC', 'no-control': 'DPF-020' })] });

				await runWebhook(telegramCallback(111111111, 1, 903, encodeCb(['ei', '10.0.0.5'])));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, DOMAINS.equipo);
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '10.0.0.5', key: 'DPF-021' }));
				expect(bodyOf(0).text).toBe(
					[
						'¿Agregar este equipo?',
						'Área: DPF — Dirección de Presupuesto y Finanzas',
						'Dirección: DPYC',
						'No. Control: DPF-021',
						'Usuario: Juan',
						'IP: 10.0.0.5',
					].join('\n'),
				);
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[
						{ text: 'Confirmar', callback_data: encodeCb(['y']) },
						{ text: 'Cancelar', callback_data: encodeCb(['x']) },
					],
				]);
				expect(insertRow).not.toHaveBeenCalled();
			});

			it('the summary shows the freshly recomputed No. Control if another equipo took the one shown earlier', async () => {
				vi.mocked(getFlow).mockResolvedValue(ipFlow());
				mockFetchRowsByDomain({ equipo: [equipoRow({ 'no-control': 'DPF-021' })] });

				await runWebhook(telegramCallback(111111111, 1, 903, encodeCb(['ei', '10.0.0.5'])));

				expect(bodyOf(0).text).toContain('No. Control: DPF-022');
				expect(bodyOf(0).text).toContain('Dirección: Dirección de Presupuesto y Finanzas');
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '10.0.0.5', key: 'DPF-022' }));
			});

			it('tapping an IP with no equipoCrear flow pending answers with the expired alert and stores nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(null);

				await runWebhook(telegramCallback(111111111, 1, 903, encodeCb(['ei', '10.0.0.5'])));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe(EXPIRED);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a viewer tapping an IP gets the insufficient-role alert and stores nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(ipFlow());

				await runWebhook(telegramCallback(333333333, 1, 903, encodeCb(['ei', '10.0.0.5'])), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe('No tienes permiso para esa acción.');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('Cancelar on the summary clears the flow and says "Creación cancelada."', async () => {
				vi.mocked(getFlow).mockResolvedValue({ ...ipFlow(), value: '10.0.0.5' });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['x'])));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()[0]).toBe('Creación cancelada.');
				expect(insertRow).not.toHaveBeenCalled();
			});
		});

		describe('Confirmar', () => {
			const confirmFlow = (overrides: Partial<FlowState> = {}) =>
				pendingEquipoCrearFlow({
					key: 'DPF-021',
					equipoCrearArea: 'DPF',
					equipoCrearStage: 'ip',
					equipoCrearUsuario: 'Juan',
					promptMessageId: 903,
					value: '10.0.0.5',
					...overrides,
				});

			beforeEach(() => {
				vi.mocked(findRowByKey).mockImplementation(async (_token, _sheet, domain, key) =>
					domain.id === 'ip-libre' && key === '10.0.0.5' ? { rowNumber: 4, row: ['10.0.0.5', '2026-01-01'] } : null,
				);
			});

			it('appends the equipo row (usuario, ip, dirección, no. control in column order), then deletes the IP libre, logs, and replies', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow());
				mockFetchRowsByDomain({
					equipo: [
						equipoRow({ usuario: 'Ana', ip: '10.0.0.2', direccion: 'DPYC', 'no-control': 'DPF-019' }),
						equipoRow({ usuario: 'Luis', ip: '10.0.0.3', direccion: 'DPYC', 'no-control': 'DPF-020' }),
						equipoRow({ usuario: 'Eva', ip: '10.0.0.4', direccion: 'Administración', 'no-control': 'DA-001' }),
					],
				});

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y']), { first_name: 'Brandon' }));

				// 3 existing data rows (rows 2-4) -> the new row goes right after them, row 5.
				// A..G as captured (E = DIRECCION learned from the DPF-* rows), then the
				// 17 view-only extras (H..X) blank on the brand-new row.
				expect(insertRow).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, DOMAINS.equipo, 5, [
					'Juan',
					'10.0.0.5',
					'',
					'',
					'DPYC',
					'',
					'DPF-021',
					...Array(17).fill(''),
				]);
				expect(deleteRow).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, DOMAINS['ip-libre'], 4);
				// Write the equipo row BEFORE freeing the IP, so a failure never loses it.
				expect(vi.mocked(insertRow).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deleteRow).mock.invocationCallOrder[0]);
				expect(logAction).toHaveBeenCalledWith(
					'fake-access-token',
					testEnv.SHEET_ID,
					expect.objectContaining({
						action: 'crear',
						domain: 'equipo',
						key: 'DPF-021',
					}),
				);
				expect(vi.mocked(logAction).mock.calls[0][2].detail).toContain('10.0.0.5');
				expect(vi.mocked(logAction).mock.calls[0][2].detail).toContain('DPYC');
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()[0]).toBe('Agregué el equipo DPF-021 (Juan) con IP 10.0.0.5.');
				expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
			});

			it("falls back to the área's full name for DIRECCION when no DPF-* row has one", async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow({ key: 'DPF-001' }));
				mockFetchRowsByDomain({ equipo: [equipoRow({ direccion: 'DPYC', 'no-control': 'DPL-001' })] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				const values = vi.mocked(insertRow).mock.calls[0][4];
				expect(values[4]).toBe('Dirección de Presupuesto y Finanzas');
				expect(values[6]).toBe('DPF-001');
			});

			it("VIS writes DIRECCION 'Visitante' and No. Control VIS-NNN", async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow({ key: 'VIS-001', equipoCrearArea: 'VIS' }));
				mockFetchRowsByDomain({ equipo: [] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				const values = vi.mocked(insertRow).mock.calls[0][4];
				expect(values[4]).toBe('Visitante');
				expect(values[6]).toBe('VIS-001');
				expect(sentTexts()[0]).toBe('Agregué el equipo VIS-001 (Juan) con IP 10.0.0.5.');
			});

			it('race: if the shown No. Control was taken meanwhile, recomputes and writes the next free one, and says so', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow());
				mockFetchRowsByDomain({
					equipo: [equipoRow({ 'no-control': 'DPF-020' }), equipoRow({ usuario: 'Otro', ip: '10.0.0.7', 'no-control': ' dpf-021 ' })],
				});

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				expect(vi.mocked(insertRow).mock.calls[0][4][6]).toBe('DPF-022');
				expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ key: 'DPF-022' }));
				expect(sentTexts()[0]).toBe(
					'Agregué el equipo DPF-022 (Juan) con IP 10.0.0.5.\nNota: el No. Control DPF-021 ya lo tomó otro equipo, así que se asignó DPF-022.',
				);
			});

			it('a flow without an área (stale, from before this flow existed) answers with the expired alert and writes nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow({ equipoCrearArea: undefined }));
				mockFetchRowsByDomain({ equipo: [] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				expect(insertRow).not.toHaveBeenCalled();
				expect(deleteRow).not.toHaveBeenCalled();
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe(EXPIRED);
			});

			it('does not delete the IP libre if writing the equipo row fails', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow());
				mockFetchRowsByDomain({ equipo: [] });
				vi.mocked(insertRow).mockRejectedValue(new Error('boom'));

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				expect(deleteRow).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual(['Ocurrió un error procesando tu solicitud.']);
			});

			it('race: if the IP is no longer in IPs Libres, writes nothing, clears the flow and asks to start over', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow());
				vi.mocked(findRowByKey).mockResolvedValue(null);
				mockFetchRowsByDomain({ equipo: [] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				expect(insertRow).not.toHaveBeenCalled();
				expect(deleteRow).not.toHaveBeenCalled();
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()[0]).toContain('10.0.0.5');
				expect(sentTexts()[0]).toContain('ya no está en IPs libres');
				expect(sentTexts()[0]).toContain('Vuelve a empezar');
			});

			it('writes nothing if an existing equipo already has that IP', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow());
				mockFetchRowsByDomain({ equipo: [equipoRow({ usuario: 'Ana', ip: ' 10.0.0.5 ', 'no-control': 'EQ-01' })] });

				await runWebhook(telegramCallback(111111111, 1, 904, encodeCb(['y'])));

				expect(insertRow).not.toHaveBeenCalled();
				expect(deleteRow).not.toHaveBeenCalled();
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()[0]).toContain('EQ-01');
			});

			it('a viewer confirming gets the insufficient-role alert and nothing is written', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmFlow());

				await runWebhook(telegramCallback(333333333, 1, 904, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

				expect(insertRow).not.toHaveBeenCalled();
				expect(deleteRow).not.toHaveBeenCalled();
				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0).text).toBe('No tienes permiso para esa acción.');
			});
		});
	});

	describe('Borrar ip-libre (reached by tapping a row in Listar, no separate Consultar)', () => {
		it('tapping a listed IP shows the IP itself as text with a Borrar button and Menú row, sending no Google request', async () => {
			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', 'f', '10.0.0.5'])));

			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.text).toBe('10.0.0.5');
			expect(body.reply_markup.inline_keyboard).toEqual([
				[{ text: '🗑️ Borrar', callback_data: encodeCb(['b', 'f', '10.0.0.5']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
			expect(findRowByKey).not.toHaveBeenCalled();
		});

		it('tapping Borrar edits the message in place into a Confirmar/Cancelar prompt and stores a delete-kind flow, with no deletion yet', async () => {
			await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['b', 'f', '10.0.0.5'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.message_id).toBe(50);
			expect(body.text).toBe('¿Borrar "10.0.0.5" de IPs libres? Esta acción no se puede deshacer.');
			const buttons = body.reply_markup.inline_keyboard[0];
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
			expect(putFlow).toHaveBeenCalledWith(
				testEnv.FLOW_KV,
				'111111111',
				expect.objectContaining({ kind: 'delete', domain: 'ip-libre', key: '10.0.0.5' }),
			);
			expect(deleteRow).not.toHaveBeenCalled();
		});

		it('Confirmar re-resolves the row fresh by key and deletes it via deleteRow, never a cached rowNumber', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow({ key: '10.0.0.5' }));
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 6, row: ['10.0.0.5', '2026-01-01'] });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			expect(findRowByKey).toHaveBeenCalledWith(
				'fake-access-token',
				testEnv.SHEET_ID,
				expect.objectContaining({ id: 'ip-libre' }),
				'10.0.0.5',
			);
			expect(deleteRow).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'ip-libre' }), 6);
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(sentTexts()[0]).toContain('10.0.0.5');
			expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
		});

		it('Confirmar reports not-found and does not delete when the row is already gone', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow({ key: '10.0.0.5' }));
			vi.mocked(findRowByKey).mockResolvedValue(null);

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			expect(deleteRow).not.toHaveBeenCalled();
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(bodyOf(0)).toMatchObject({ show_alert: true });
			expect(bodyOf(0).text).toContain('10.0.0.5');
		});

		it('Cancelar deletes nothing, clears the flow, and confirms cancellation', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow());

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['x'])));

			expect(deleteRow).not.toHaveBeenCalled();
			expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			expect(sentTexts()[0]).toBe('Eliminación cancelada.');
		});
	});

	// Lecturas de Tóner ("t" for "tóner") is deliberately NOT a DomainConfig:
	// it's an append-only history log (multiple rows per printer, no single-key
	// row to edit/delete), so it doesn't fit the equipo/servidor/ip-libre
	// single-key-lookup shape. It still reuses menuButtonRow(), the
	// force_reply guided-flow pattern, and ACTION_ROLE, just wired by hand
	// instead of through DOMAINS/resolveAlias.
	describe('Lecturas de Tóner', () => {
		const TONER_CREAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';
		const TONER_LISTAR_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora para ver su historial:';

		it('the domain menu includes a 5th "Lecturas de Tóner" button', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/menu'));

			const rows = bodyOf(0).reply_markup.inline_keyboard;
			expect(rows.flat()).toContainEqual({ text: '💧 Lecturas de Tóner', callback_data: encodeCb(['d', 't']), style: 'primary' });
		});

		it('tapping it opens a 3-action selector (Listar/Crear/Informe), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['d', 't'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
				[
					{ text: 'Listar', callback_data: encodeCb(['tl']) },
					{ text: 'Crear', callback_data: encodeCb(['tc']) },
				],
				[{ text: '📊 Informe', callback_data: encodeCb(['ti']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('a viewer sees Listar and Informe (both listar-gated), not Crear', async () => {
			await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['d', 't'])), undefined, envWithRoles('333333333:viewer'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Listar', '📊 Informe']);
		});

		describe('Crear', () => {
			it('/nt and the Crear button both send the same force_reply IP prompt and store a toner/ip-stage flow', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 501 } }));

				await runWebhook(telegramUpdate(111111111, 1, '/nt'));

				expect(bodyOf(0).text).toBe(TONER_CREAR_IP_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'toner', tonerStage: 'ip', promptMessageId: 501 }),
				);
			});

			it('a viewer typing /nt gets the insufficient-role message and no flow is stored', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/nt'), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('an unknown IP replied at the ip step errors, clears the flow, and asks nothing further', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramReply(111111111, 1, '10.0.0.99', 501));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'impresora' }));
				expect(sentTexts()[0]).toContain('10.0.0.99');
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('typing just the last octet resolves to the one printer whose IP ends with it', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(findRowByKey).mockResolvedValue(null); // "099" isn't a full IP, exact match misses
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [
						['172.16.1.099', '', '', '', '', 'B/N', '', ''],
						['172.16.1.028', '', '', '', '', 'COLOR', '', ''],
					],
				});
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 502 } }));

				await runWebhook(telegramReply(111111111, 1, '099', 501));

				expectBnPrompt();
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ key: '172.16.1.099' }));
			});

			it('regression: tolerates a stray trailing space in the real IP cell when matching by last octet', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(findRowByKey).mockResolvedValue(null);
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.099 ', '', '', '', '', 'B/N', '', '']] });
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 502 } }));

				await runWebhook(telegramReply(111111111, 1, '099', 501));

				expectBnPrompt();
			});

			it('typing the printer\'s "# Control" number (not its IP) also resolves it', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [['172.16.1.099', '', '', '', '', 'B/N', '1272', '']],
				});
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 502 } }));

				await runWebhook(telegramReply(111111111, 1, '1272', 501));

				expectBnPrompt();
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ key: '172.16.1.099' }));
			});

			it('an ambiguous last octet (matches 2+ printers) offers them as buttons and keeps the flow alive', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(findRowByKey).mockResolvedValue(null);
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [
						['172.16.1.099', 'Recepción', '', '', '', 'B/N', '', ''],
						['172.16.2.099', 'Almacén', '', '', '', 'B/N', '', ''],
					],
				});

				await runWebhook(telegramReply(111111111, 1, '099', 501));

				expect(sentTexts()[0]).toBe('Hay 2 impresoras que coinciden con "099". Elige una:');
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[{ text: '172.16.1.099 — Recepción', callback_data: encodeCb(['ap', 'tc', '172.16.1.099']) }],
					[{ text: '172.16.2.099 — Almacén', callback_data: encodeCb(['ap', 'tc', '172.16.2.099']) }],
					[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
				]);
				expect(clearFlow).not.toHaveBeenCalled();
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('tapping one of the ambiguous printers continues the capture for that printer', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [
						['172.16.1.099', '', '', '', '', 'B/N', '', ''],
						['172.16.2.099', '', '', '', '', 'B/N', '', ''],
					],
				});

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ap', 'tc', '172.16.2.099'])));

				expect(bodyOf(1).text).toBe(TONER_BN_PROMPT);
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ key: '172.16.2.099', tonerStage: 'values' }));
			});

			it('tapping an ambiguous-printer button after the capture expired alerts instead of guessing', async () => {
				vi.mocked(getFlow).mockResolvedValue(null);

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ap', 'tc', '172.16.2.099'])));

				expect(putFlow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
			});

			it('a B/N printer (TIPO unset, treated the same as B/N) only prompts for NEGRO', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.099']] });
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 499 } }));
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 502 } }));

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 501));

				expectBnPrompt();
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'toner', tonerStage: 'values', tonerTipo: 'B/N', key: '172.16.1.099', promptMessageId: 502 }),
				);
			});

			it('a B/N printer with TIPO explicitly "B/N" behaves the same', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				const row = DOMAINS.impresora.fields.map((f) => (f.id === 'tipo' ? 'B/N' : f.id === 'ip' ? '172.16.1.099' : 'x'));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 501));

				expectBnPrompt();
			});

			it('a COLOR printer prompts for all four values', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerIpFlow());
				const row = DOMAINS.impresora.fields.map((f) => (f.id === 'tipo' ? 'COLOR' : f.id === 'ip' ? '172.16.1.028' : 'x'));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501));

				expect(calledMethods()).toEqual(['sendMessage']);
				expect(bodyOf(0).text).toBe('Negro (1 de 4): escribe el % de tóner que marca la impresora (del 0 al 100).\nEjemplo: 80');
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ tonerTipo: 'COLOR' }));
			});

			it('an invalid NEGRO value (out of 0-100 range) explains what to type and re-asks, no confirm step', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true }));
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 503 } }));

				await runWebhook(telegramReply(111111111, 1, '150', 502));

				expect(sentTexts()[0]).toBe('"150" no es un valor válido. Escribe un número del 0 al 100 (ejemplo: 80), o usa los botones Bien / Bajo.');
				expect(bodyOf(1).text).toBe(TONER_BN_PROMPT);
				expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ promptMessageId: 503 }));
				expect(putFlow).not.toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: expect.anything() }));
			});

			it('a non-integer NEGRO value is rejected', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());

				await runWebhook(telegramReply(111111111, 1, '12.5', 502));

				expect(sentTexts()[0]).toContain('no es un valor válido');
			});

			it('a trailing % sign is tolerated ("80%" = 80)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());

				await runWebhook(telegramReply(111111111, 1, '80 %', 502));

				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '80' }));
			});

			describe('COLOR printers are asked one color at a time', () => {
				const colorFlow = (overrides: Partial<FlowState> = {}) =>
					pendingTonerValuesFlow({ tonerTipo: 'COLOR', key: '172.16.1.028', ...overrides });

				it('a valid Negro moves on to Azul (2 de 4), showing progress, without a confirm step yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(colorFlow());
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 503 } }));

					await runWebhook(telegramReply(111111111, 1, '80', 502));

					expect(bodyOf(0).text).toBe(
						'Negro: 80% ✓\n\nAzul (2 de 4): escribe el % de tóner que marca la impresora (del 0 al 100).\nEjemplo: 80',
					);
					expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ tonerParcial: '80', promptMessageId: 503, value: undefined }),
					);
				});

				it('the last color (Amarillo) completes the reading and shows the summary', async () => {
					vi.mocked(getFlow).mockResolvedValue(colorFlow({ tonerParcial: '92 32 27' }));

					await runWebhook(telegramReply(111111111, 1, '93', 502));

					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ value: '92 32 27 93', tonerParcial: undefined }),
					);
					const text = bodyOf(0).text;
					expect(text).toContain('Negro: 92%');
					expect(text).toContain('Amarillo: 93%');
					expect(bodyOf(0).reply_markup.inline_keyboard[0].map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
				});

				it('an invalid value mid-way re-asks the same color, keeping what was already captured', async () => {
					vi.mocked(getFlow).mockResolvedValue(colorFlow({ tonerParcial: '92' }));
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true }));
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 504 } }));

					await runWebhook(telegramReply(111111111, 1, 'mucho', 502));

					expect(sentTexts()[0]).toBe('"mucho" no es un valor válido. Escribe solo un número del 0 al 100, por ejemplo 80.');
					expect(bodyOf(1).text).toContain('Azul (2 de 4)');
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ tonerParcial: '92', promptMessageId: 504 }),
					);
				});

				it('"bien"/"bajo" is not accepted for COLOR', async () => {
					vi.mocked(getFlow).mockResolvedValue(colorFlow());

					await runWebhook(telegramReply(111111111, 1, 'bajo', 502));

					expect(sentTexts()[0]).toContain('no es un valor válido');
				});

				it('still accepts all four values in one line at the first step (old habit)', async () => {
					vi.mocked(getFlow).mockResolvedValue(colorFlow());

					await runWebhook(telegramReply(111111111, 1, '92 32 27 93', 502));

					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '92 32 27 93' }));
					expect(bodyOf(0).text).toContain('Rosa: 27%');
				});
			});

			describe('Bien/Bajo buttons (kind tb) for B/N printers', () => {
				it('tapping Bajo shows the summary with "bajo" as the reading', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['tb', 'bajo'])));

					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'bajo' }));
					expect(bodyOf(0).text).toContain('Negro: bajo');
					expect(logTonerReading).not.toHaveBeenCalled();
				});

				it('with no B/N toner capture in progress it alerts instead of guessing', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ tonerTipo: 'COLOR' }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['tb', 'bien'])));

					expect(putFlow).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});

				it('a viewer gets an insufficient-role alert', async () => {
					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['tb', 'bien'])), undefined, envWithRoles('333333333:viewer'));

					expect(putFlow).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});
			});

			it('a valid NEGRO-only value shows a Confirmar/Cancelar summary and does not write yet', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());

				await runWebhook(telegramReply(111111111, 1, '15', 502));

				expect(logTonerReading).not.toHaveBeenCalled();
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '15' }));
				expect(bodyOf(0).text).toContain('172.16.1.099');
				expect(bodyOf(0).text).toContain('Negro: 15%');
				const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
			});

			it.each(['bien', 'bajo', 'BAJO'])(
				'a B/N printer can also reply "%s" instead of a number, shown as-is in the summary',
				async (reply) => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());

					await runWebhook(telegramReply(111111111, 1, reply, 502));

					expect(logTonerReading).not.toHaveBeenCalled();
					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: reply.toLowerCase() }));
					expect(bodyOf(0).text).toContain(`Negro: ${reply.toLowerCase()}`);
					expect(bodyOf(0).text).not.toContain('%');
				},
			);


			it('replying "cancelar" at either stage clears the flow without writing', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow());

				await runWebhook(telegramReply(111111111, 1, 'cancelar', 502));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(logTonerReading).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual(['Creación cancelada.']);
			});

			it('Confirmar logs the reading (NEGRO-only) with CAPTURADO POR from the caller, clears the flow, and confirms', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '80' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Juan' }));

				expect(logTonerReading).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
					ip: '172.16.1.099',
					negro: 80,
					azul: undefined,
					rosa: undefined,
					amarillo: undefined,
					capturadoPor: 'Juan (id:111111111)',
				});
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()[0]).toContain('172.16.1.099');
			});

			it('Confirmar logs a full COLOR reading with all four values', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ tonerTipo: 'COLOR', key: '172.16.1.028', value: '92 32 27 93' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Ana' }));

				expect(logTonerReading).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
					ip: '172.16.1.028',
					negro: 92,
					azul: 32,
					rosa: 27,
					amarillo: 93,
					capturadoPor: 'Ana (id:111111111)',
				});
			});

			it('appends a low-toner warning to the confirmation when a captured value is below the default threshold (20)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(sentTexts()[0]).toContain('⚠️');
				expect(sentTexts()[0]).toContain('Negro');
				expect(sentTexts()[0]).toContain('15%');
			});

			it('no warning is appended when every captured value is at/above the threshold', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '80' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(sentTexts()[0]).not.toContain('⚠️');
			});

			it('LOW_TONER_THRESHOLD replaces the default threshold (40 -> 30% warns)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '30' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])), undefined, { ...testEnv, LOW_TONER_THRESHOLD: '40' });

				expect(sentTexts()[0]).toContain('⚠️ Negro está en 30%, por debajo del umbral.');
			});

			it('LOW_TONER_THRESHOLD can also lower the threshold (10 -> 15% does not warn)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])), undefined, { ...testEnv, LOW_TONER_THRESHOLD: '10' });

				expect(sentTexts()[0]).not.toContain('⚠️');
			});

			it.each(['abc', '-5', '150'])('an invalid LOW_TONER_THRESHOLD (%j) falls back to 20', async (raw) => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])), undefined, { ...testEnv, LOW_TONER_THRESHOLD: raw });

				expect(sentTexts()[0]).toContain('⚠️ Negro está en 15%, por debajo del umbral.');
			});

			it('the confirmation offers "Agregar otra lectura" (reusing the tc kind) so a batch of printers doesn\'t need the menu each time', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '80' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons).toEqual(
					expect.arrayContaining([
						{ text: '➕ Agregar otra lectura', callback_data: encodeCb(['tc']) },
						{ text: '◀ Menú', callback_data: encodeCb(['m']) },
					]),
				);
			});

			it('a "bajo" NEGRO reading logs the text as-is and always warns, regardless of the numeric threshold', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: 'bajo' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(logTonerReading).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ negro: 'bajo' }));
				expect(sentTexts()[0]).toContain('⚠️');
				expect(sentTexts()[0]).not.toContain('%');
			});

			it('a "bien" NEGRO reading logs the text as-is and never warns', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: 'bien' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(logTonerReading).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ negro: 'bien' }));
				expect(sentTexts()[0]).not.toContain('⚠️');
			});

			it('the reading is also logged to the shared audit log as a "crear" action', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '80' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(logAction).toHaveBeenCalledWith(
					'fake-access-token',
					testEnv.SHEET_ID,
					expect.objectContaining({ action: 'crear', key: '172.16.1.099' }),
				);
			});

			it('when logTonerReading fails, the user is told the reading was not recorded (error propagates, no silent success)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '80' }));
				vi.mocked(logTonerReading).mockRejectedValue(new Error('append failed'));
				vi.spyOn(console, 'error').mockImplementation(() => {});

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
				expect(clearFlow).not.toHaveBeenCalled();
			});

			describe('low-stock follow-up (Stock de Consumibles wiring)', () => {
				function printerRowWithModelo(modelo: string) {
					return DOMAINS.impresora.fields.map((f) => (f.id === 'modelo' ? modelo : f.id === 'ip' ? '172.16.1.099' : 'x'));
				}

				it("each low color gets one short follow-up: this printer's stock, then compatible stock (same MODELO) as a suggestion, with Pedir al proveedor", async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('E73130') });
					vi.mocked(findAllStockUnits).mockResolvedValue([
						['172.16.1.099', 'E73130', '2', '', '', '', '2026-12-01'],
						['172.16.1.061', 'E73130', '3', '', '', '', '2026-12-01'],
						['172.16.1.028', 'X4300LX', '7', '', '', '', '2026-12-01'],
					]);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(calledMethods()).toEqual(['sendMessage', 'sendMessage', 'answerCallbackQuery']);
					expect(sentTexts()[1]).toBe('Negro — stock disponible para este equipo: 2\nSugerencia: stock compatible disponible (E73130): 3');
					expect(bodyOf(1).reply_markup.inline_keyboard.flat()).toEqual([
						{ text: 'Pedir al proveedor', callback_data: encodeCb(['sp', 'negro', '172.16.1.099']) },
						{ text: '◀ Menú', callback_data: encodeCb(['m']) },
					]);
					expect(findAllStockUnits).toHaveBeenCalledTimes(1);
					expect(consumeStock).not.toHaveBeenCalled();
				});

				it('omits the suggestion line when no other printer of the same MODELO has stock', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('E73130') });
					vi.mocked(findAllStockUnits).mockResolvedValue([['172.16.1.099', 'E73130', '2', '', '', '', '2026-12-01']]);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(sentTexts()[1]).toBe('Negro — stock disponible para este equipo: 2');
				});

				it('says there is no stock for this printer, and still suggests compatible stock when it exists', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('E73130') });
					vi.mocked(findAllStockUnits).mockResolvedValue([['172.16.1.061', 'E73130', '1', '', '', '', '2026-12-01']]);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(sentTexts()[1]).toBe('Negro — sin stock para este equipo\nSugerencia: stock compatible disponible (E73130): 1');
				});

				it('with no stock anywhere, the follow-up is a single line with the Pedir al proveedor button', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '15' }));
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('E73130') });

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(sentTexts()[1]).toBe('Negro — sin stock para este equipo');
					expect(bodyOf(1).reply_markup.inline_keyboard.flat().map((b: { text: string }) => b.text)).toEqual(['Pedir al proveedor', '◀ Menú']);
				});

				it('never sends a follow-up (nor reads stock) when no value was actually low', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingTonerValuesFlow({ value: '80' }));
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('E73130') });

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
					expect(findAllStockUnits).not.toHaveBeenCalled();
				});

				it('tapping "Pedir al proveedor" creates a tinta report for this printer/model/color and confirms', async () => {
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('HP-2055') });

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['sp', 'negro', '172.16.1.099']), { first_name: 'Ana' }));

					expect(createTintaReport).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ ip: '172.16.1.099', modelo: 'HP-2055', color: 'negro' }),
					);
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'crear', domain: 'reportes' }),
					);
					expect(sentTexts()[0]).toContain('172.16.1.099');
					// Unchanged by the optional-# de reporte feature: no number asked, created on the tap.
					expect(vi.mocked(createTintaReport).mock.calls[0][2]).not.toHaveProperty('numeroReporte');
					expect(putFlow).not.toHaveBeenCalled();
					expect(sentTexts()).toEqual(['Creé un reporte de tinta para 172.16.1.099 (negro). Quedó pendiente de pedido.', undefined]);
				});

				it('a viewer tapping "Pedir al proveedor" gets an insufficient-role alert and no report is created', async () => {
					await runWebhook(
						telegramCallback(333333333, 1, 60, encodeCb(['sp', 'negro', '172.16.1.099'])),
						undefined,
						envWithRoles('333333333:viewer'),
					);

					expect(createTintaReport).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});

				it('tapping "Ya tengo stock" shows a Confirmar/Cancelar step and consumes nothing yet', async () => {
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('HP-2055') });

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['su', 'negro', '172.16.1.099'])));

					expect(consumeStock).not.toHaveBeenCalled();
					expect(sentTexts()[0]).toContain('¿Confirmas');
					expect(sentTexts()[0]).toContain('HP-2055');
					const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
					expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', '❌ Cancelar']);
					expect(buttons[0].callback_data).toBe(encodeCb(['sc', 'negro', '172.16.1.099']));
					expect(buttons[1].callback_data).toBe(encodeCb(['x']));
				});

				it('a viewer tapping "Ya tengo stock" gets an insufficient-role alert and no confirm screen is shown', async () => {
					await runWebhook(
						telegramCallback(333333333, 1, 60, encodeCb(['su', 'negro', '172.16.1.099'])),
						undefined,
						envWithRoles('333333333:viewer'),
					);

					expect(consumeStock).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});

				describe('Confirmar on "Ya tengo stock" (kind sc)', () => {
					it('consumes one unit for this printer/model/color and confirms', async () => {
						vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('HP-2055') });
						vi.mocked(consumeStock).mockResolvedValue(true);

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['sc', 'negro', '172.16.1.099'])));

						expect(consumeStock).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, '172.16.1.099', 'negro');
						expect(sentTexts()[0]).not.toContain('No había');
					});

					it('when nothing is actually available (race) tells the user clearly, not a silent success', async () => {
						vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRowWithModelo('HP-2055') });
						vi.mocked(consumeStock).mockResolvedValue(false);

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['sc', 'negro', '172.16.1.099'])));

						expect(sentTexts()[0]).toContain('No había');
					});

					it('a viewer gets an insufficient-role alert and nothing is consumed', async () => {
						await runWebhook(
							telegramCallback(333333333, 1, 60, encodeCb(['sc', 'negro', '172.16.1.099'])),
							undefined,
							envWithRoles('333333333:viewer'),
						);

						expect(consumeStock).not.toHaveBeenCalled();
						expect(bodyOf(0)).toMatchObject({ show_alert: true });
					});
				});

				it('tapping ❌ Cancelar on the "Ya tengo stock" confirm step cancels without consuming (generic x kind)', async () => {
					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['x'])));

					expect(consumeStock).not.toHaveBeenCalled();
					expect(sentTexts()[0]).toBe('Cancelado.');
				});
			});
		});

		describe('Listar', () => {
			it('/lt and the Listar button both send the same force_reply IP prompt, no FlowState stored (mirrors consultar)', async () => {
				await runWebhook(telegramUpdate(111111111, 1, '/lt'));

				expect(bodyOf(0).text).toBe(TONER_LISTAR_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a viewer typing /lt still works (viewer+)', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/lt'), undefined, envWithRoles('333333333:viewer'));

				expect(bodyOf(0).text).toBe(TONER_LISTAR_PROMPT);
			});

			it('replying "cancelar" to the listar prompt cancels without a lookup', async () => {
				await runWebhook(telegramReply(111111111, 1, 'cancelar', 501, TONER_LISTAR_PROMPT));

				expect(findTonerReadingsByIp).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual(['Consulta cancelada.']);
			});

			it('an ambiguous identifier offers the matching printers as buttons; tapping one shows its history', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.099'], ['172.16.2.099']] });

				await runWebhook(telegramReply(111111111, 1, '099', 501, TONER_LISTAR_PROMPT));

				const callbacks = bodyOf(0).reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
				expect(callbacks).toEqual([encodeCb(['ap', 'tl', '172.16.1.099']), encodeCb(['ap', 'tl', '172.16.2.099']), encodeCb(['m'])]);

				fetchSpy.mockClear();
				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ap', 'tl', '172.16.2.099'])));
				expect(findTonerReadingsByIp).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, '172.16.2.099');
			});

			it('a viewer can pick an ambiguous printer for its history (viewer+)', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.2.099']] });

				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['ap', 'tl', '172.16.2.099'])), undefined, envWithRoles('333333333:viewer'));

				expect(findTonerReadingsByIp).toHaveBeenCalled();
			});

			it('replying with an IP shows its history, most-recent-first, paginated', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.099']] });
				vi.mocked(findTonerReadingsByIp).mockResolvedValue([
					['2026-08-01', '172.16.1.099', '80', '', '', '', 'Juan'],
					['2026-09-01', '172.16.1.099', '60', '', '', '', 'Ana'],
				]);

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 501, TONER_LISTAR_PROMPT));

				expect(findTonerReadingsByIp).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, '172.16.1.099');
				const text = bodyOf(0).text;
				// Most-recent-first: the 09-01 reading must appear before 08-01.
				expect(text.indexOf('2026-09-01')).toBeLessThan(text.indexOf('2026-08-01'));
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-1)).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
			});

			it('reports no readings for an IP with none, without erroring', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['10.0.0.1']] });
				vi.mocked(findTonerReadingsByIp).mockResolvedValue([]);

				await runWebhook(telegramReply(111111111, 1, '10.0.0.1', 501, TONER_LISTAR_PROMPT));

				expect(sentTexts()[0]).toContain('10.0.0.1');
			});

			it('typing just the last octet resolves to the matching printer and shows its history', async () => {
				vi.mocked(findRowByKey).mockResolvedValue(null);
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.099', '', '', '', '', 'B/N', '', '']] });
				vi.mocked(findTonerReadingsByIp).mockResolvedValue([['2026-09-01', '172.16.1.099', '60', '', '', '', 'Ana']]);

				await runWebhook(telegramReply(111111111, 1, '099', 501, TONER_LISTAR_PROMPT));

				expect(findTonerReadingsByIp).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, '172.16.1.099');
			});

			it('a printer id/IP that matches nothing (exact or by octet) reports not found', async () => {
				vi.mocked(findRowByKey).mockResolvedValue(null);
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramReply(111111111, 1, '999', 501, TONER_LISTAR_PROMPT));

				expect(findTonerReadingsByIp).not.toHaveBeenCalled();
				expect(sentTexts()[0]).toContain('999');
			});

			it('paginates 10 per page with prev/next nav, keyed by ip+page', async () => {
				const rows = Array.from({ length: 15 }, (_, i) => [
					`2026-08-${String(i + 1).padStart(2, '0')}`,
					'172.16.1.099',
					'50',
					'',
					'',
					'',
					'X',
				]);
				vi.mocked(findTonerReadingsByIp).mockResolvedValue(rows);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['tp', '172.16.1.099', '2'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toContain('página 2 de 2');
			});
		});

		describe('Informe', () => {
			function printerRow(overrides: { ip?: string; modelo?: string; tipo?: string; ubicacion?: string; noControl?: string } = {}) {
				return DOMAINS.impresora.fields.map((f) => {
					if (f.id === 'ip') return overrides.ip ?? '172.16.1.099';
					if (f.id === 'modelo') return overrides.modelo ?? 'HP-2055';
					if (f.id === 'tipo') return overrides.tipo ?? 'B/N';
					if (f.id === 'ubicacion') return overrides.ubicacion ?? 'Piso 1';
					if (f.id === 'no-control') return overrides.noControl ?? 'CTRL-1';
					return '';
				});
			}

			it('/it and the 📊 Informe button both fetch impresoras/lecturas/stock once and send a CSV document', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerRow()] });
				vi.mocked(findAllTonerReadings).mockResolvedValue([['2026-09-01', '172.16.1.099', '15', '', '', '', 'Ana']]);
				vi.mocked(findAllStockUnits).mockResolvedValue([]);

				await runWebhook(telegramUpdate(111111111, 1, '/it'));

				expect(fetchRows).toHaveBeenCalledTimes(1);
				expect(findAllTonerReadings).toHaveBeenCalledTimes(1);
				expect(findAllStockUnits).toHaveBeenCalledTimes(1);
				expect(calledMethods()).toEqual(['sendDocument']);

				const form = documentBodyOf(0);
				expect(form.get('chat_id')).toBe('1');
				expect(form.get('caption')).toBe('Informe de tóner');
				const doc = form.get('document') as File;
				expect(doc.name).toMatch(/^informe-toner-\d{4}-\d{2}-\d{2}\.csv$/);
				// UTF-16LE+BOM (see sendDocument) -- doc.text() always assumes UTF-8
				// and would garble it.
				const csv = new TextDecoder('utf-16le').decode(await doc.arrayBuffer());
				expect(csv).toContain('172.16.1.099');
				expect(csv).toContain('15%');
			});

			it("shows each printer's own stock (by IP), not a total shared across printers with the same modelo", async () => {
				const printerA = printerRow({ ip: '172.16.1.72', modelo: 'E73130', noControl: 'A' });
				const printerB = printerRow({ ip: '172.16.1.202', modelo: 'E73130', noControl: 'B' });
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerA, printerB] });
				vi.mocked(findAllTonerReadings).mockResolvedValue([
					['2026-09-01', '172.16.1.72', '15', '', '', '', 'Ana'],
					['2026-09-01', '172.16.1.202', '15', '', '', '', 'Ana'],
				]);
				// Two E73130 printers, but stock is recorded per-printer: only .72
				// has any negro stock -- .202 must show 0, not .72's count.
				vi.mocked(findAllStockUnits).mockResolvedValue([['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14']]);

				await runWebhook(telegramUpdate(111111111, 1, '/it'));

				const csv = new TextDecoder('utf-16le').decode(await (documentBodyOf(0).get('document') as File).arrayBuffer());
				const lineFor72 = csv.split('\n').find((l) => l.includes('172.16.1.72'))!;
				const lineFor202 = csv.split('\n').find((l) => l.includes('172.16.1.202'))!;
				expect(lineFor72.split(',')).toContain('3');
				expect(lineFor202.split(',')).toContain('0');
			});

			it('tapping the 📊 Informe button does the same thing as /it', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['ti'])));

				expect(calledMethods()).toEqual(['sendDocument', 'answerCallbackQuery']);
			});

			it('a viewer can request the informe (viewer+, same as Listar)', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramUpdate(333333333, 1, '/it'), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['sendDocument']);
			});
		});
	});

	describe('Stock de Consumibles', () => {
		it('the domain menu includes a "Stock de Consumibles" button', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/menu'));

			const rows = bodyOf(0).reply_markup.inline_keyboard;
			expect(rows.flat()).toContainEqual({ text: '📦 Stock de Consumibles', callback_data: encodeCb(['d', 'k']), style: 'primary' });
		});

		it('tapping it opens a 4-action selector (Listar/Agregar stock/Instalar tóner/Ajustar stock), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['d', 'k'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
				[
					{ text: 'Listar', callback_data: encodeCb(['kl']) },
					{ text: 'Agregar stock', callback_data: encodeCb(['kg']) },
				],
				[
					{ text: 'Instalar tóner', callback_data: encodeCb(['ki']) },
					{ text: 'Ajustar stock', callback_data: encodeCb(['kj']) },
				],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('a viewer only sees Listar, not Agregar stock, Instalar tóner or Ajustar stock', async () => {
			await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['d', 'k'])), undefined, envWithRoles('333333333:viewer'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Listar', '◀ Menú']);
		});

		it('an editor sees Ajustar stock (editor+ gate, same as Instalar tóner)', async () => {
			await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['d', 'k'])), undefined, envWithRoles('333333333:editor'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Listar', 'Agregar stock', 'Instalar tóner', 'Ajustar stock', '◀ Menú']);
		});

		describe('Listar', () => {
			it('/lk and the Listar button both show the stock listing sorted by ULTIMA ACTUALIZACION descending (not insertion order), paginated', async () => {
				// 172.16.1.28 is stored first but was updated *later* -- a naive
				// "reverse insertion order" (the old ledger's assumption) would
				// wrongly put .99 first; sorting by ULTIMA ACTUALIZACION must not.
				vi.mocked(findAllStockUnits).mockResolvedValue([
					['172.16.1.28', 'HP-2055', '3', '', '', '', '2026-09-10'],
					['172.16.1.99', 'HP-3055', '', '5', '', '', '2026-09-01'],
				]);

				await runWebhook(telegramUpdate(111111111, 1, '/lk'));

				const text = bodyOf(0).text;
				expect(text.indexOf('172.16.1.28')).toBeLessThan(text.indexOf('172.16.1.99'));
				expect(text).toContain('172.16.1.28 (HP-2055) — Negro: 3 — 2026-09-10');
				expect(text).toContain('172.16.1.99 (HP-3055) — Azul: 5 — 2026-09-01');
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-1)).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
			});

			it('tapping "Listar" from the action selector shows the same listing via editMessageText', async () => {
				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['kl'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			});

			it('reports no stock when there are no rows, without erroring', async () => {
				await runWebhook(telegramUpdate(111111111, 1, '/lk'));

				expect(bodyOf(0).text).toContain('No hay');
			});

			it('a viewer can list stock (viewer+)', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/lk'), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['sendMessage']);
			});

			it('paginates 10 per page with prev/next nav', async () => {
				const rows = Array.from({ length: 15 }, (_, i) => [
					`172.16.1.${i}`,
					`HP-2055`,
					'1',
					'',
					'',
					'',
					`2026-08-${String(i + 1).padStart(2, '0')}`,
				]);
				vi.mocked(findAllStockUnits).mockResolvedValue(rows);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['kp', '2'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toContain('página 2 de 2');
			});
		});

		describe('Agregar stock', () => {
			const STOCK_AGREGAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';

			function printerRow(overrides: { ip?: string; tipo?: string; modelo?: string; noControl?: string } = {}) {
				return DOMAINS.impresora.fields.map((f) => {
					if (f.id === 'ip') return overrides.ip ?? '172.16.1.099';
					if (f.id === 'tipo') return overrides.tipo ?? '';
					if (f.id === 'modelo') return overrides.modelo ?? 'HP-2055';
					if (f.id === 'no-control') return overrides.noControl ?? '';
					return '';
				});
			}

			it('/gk and the Agregar stock button both send the same IP force_reply prompt and store a stock flow', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 601 } }));

				await runWebhook(telegramUpdate(111111111, 1, '/gk'));

				expect(bodyOf(0).text).toBe(STOCK_AGREGAR_IP_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'stock', promptMessageId: 601 }),
				);
			});

			it('a viewer typing /gk gets the insufficient-role message and no flow is stored', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/gk'), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('an unknown printer identifier at the ip step errors, clears the flow, asks nothing further', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramReply(111111111, 1, '10.0.0.99', 601));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'impresora' }));
				expect(sentTexts()[0]).toContain('10.0.0.99');
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('an ambiguous identifier offers the matching printers as buttons (no color buttons yet), keeping the flow', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow());
				vi.mocked(findRowByKey).mockResolvedValue(null);
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [printerRow({ ip: '172.16.1.099' }), printerRow({ ip: '172.16.2.099' })],
				});

				await runWebhook(telegramReply(111111111, 1, '099', 601));

				const callbacks = bodyOf(0).reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
				expect(callbacks).toEqual([encodeCb(['ap', 'k', '172.16.1.099']), encodeCb(['ap', 'k', '172.16.2.099']), encodeCb(['m'])]);
				expect(clearFlow).not.toHaveBeenCalled();
			});

			it('tapping an ambiguous printer continues to the cartridge buttons for it', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow());
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [printerRow({ ip: '172.16.1.099' }), printerRow({ ip: '172.16.2.099' })],
				});

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ap', 'k', '172.16.2.099'])));

				expect(bodyOf(0).reply_markup.inline_keyboard[0][0].callback_data).toBe(encodeCb(['ks', 'negro', '172.16.2.099']));
			});

			it('replying "cancelar" at the ip step clears the flow without writing', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow());

				await runWebhook(telegramReply(111111111, 1, 'cancelar', 601));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(addStock).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual(['Creación cancelada.']);
			});

			it('a B/N printer only offers the Negro cartridge button, and clears the flow (no more force_reply pending)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerRow({ tipo: 'B/N' })] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 601));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Negro', '❌ Cancelar', '◀ Menú']);
				expect(buttons[0].callback_data).toBe(encodeCb(['ks', 'negro', '172.16.1.099']));
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			});

			it('a COLOR printer offers all 4 cartridge buttons', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerRow({ tipo: 'COLOR' })] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 601));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Negro', 'Azul', 'Rosa', 'Amarillo', '❌ Cancelar', '◀ Menú']);
			});

			it('tapping a cartridge color adds 1 unit for that modelo+color, logs audit, confirms', async () => {
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow({ modelo: 'HP-2055' }) });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ks', 'negro', '172.16.1.099']), { first_name: 'Ana' }));

				expect(addStock).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
					ip: '172.16.1.099',
					modelo: 'HP-2055',
					color: 'negro',
					cantidad: 1,
					fecha: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
				});
				expect(logAction).toHaveBeenCalledWith(
					'fake-access-token',
					testEnv.SHEET_ID,
					expect.objectContaining({ action: 'crear', domain: 'stock', key: '172.16.1.099' }),
				);
				expect(sentTexts()[0]).toContain('HP-2055');
			});

			it('the confirmation offers "Agregar otra unidad" (reusing the kg kind) so a batch of units doesn\'t need the menu each time', async () => {
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow({ modelo: 'HP-2055' }) });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ks', 'negro', '172.16.1.099'])));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons).toEqual(
					expect.arrayContaining([
						{ text: '➕ Agregar otra unidad', callback_data: encodeCb(['kg']) },
						{ text: '◀ Menú', callback_data: encodeCb(['m']) },
					]),
				);
			});

			it('a viewer tapping a cartridge color gets an insufficient-role alert and nothing is added', async () => {
				await runWebhook(
					telegramCallback(333333333, 1, 60, encodeCb(['ks', 'negro', '172.16.1.099'])),
					undefined,
					envWithRoles('333333333:viewer'),
				);

				expect(addStock).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
			});
		});

		describe('Instalar tóner', () => {
			const STOCK_INSTALAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';

			function printerRow(overrides: { tipo?: string } = {}) {
				return DOMAINS.impresora.fields.map((f) => {
					if (f.id === 'ip') return '172.16.1.099';
					if (f.id === 'tipo') return overrides.tipo ?? '';
					if (f.id === 'modelo') return 'HP-2055';
					return '';
				});
			}

			it('the Instalar tóner button sends the IP force_reply prompt and stores a stock flow marked instalar', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 602 } }));

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['ki'])));

				expect(bodyOf(0).text).toBe(STOCK_INSTALAR_IP_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'stock', stockAccion: 'instalar', promptMessageId: 602 }),
				);
			});

			it('a viewer tapping Instalar tóner gets an insufficient-role alert and no flow is stored', async () => {
				await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['ki'])), undefined, envWithRoles('333333333:viewer'));

				expect(putFlow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
			});

			it('resolving the printer offers cartridge buttons that lead to the consume confirm step (su), never to addStock', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow({ stockAccion: 'instalar' }));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerRow({ tipo: 'COLOR' })] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 601));

				expect(sentTexts()[0]).toContain('instalaste');
				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Negro', 'Azul', 'Rosa', 'Amarillo', '❌ Cancelar', '◀ Menú']);
				expect(buttons[1].callback_data).toBe(encodeCb(['su', 'azul', '172.16.1.099']));
				expect(addStock).not.toHaveBeenCalled();
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			});

			it('the confirm step after picking a color asks to confirm the installation', async () => {
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow() });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['su', 'negro', '172.16.1.099'])));

				expect(sentTexts()[0]).toContain('instalaste');
				expect(consumeStock).not.toHaveBeenCalled();
			});
		});

		describe('Ajustar stock', () => {
			const IP = '172.16.1.099';
			const STOCK_AJUSTAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';
			const AJUSTE_PROMPT = (n: number) =>
				`Ajuste de Azul para ${IP} (stock actual: ${n}). Escribe cuánto sumar o restar y el motivo, por ejemplo: -1 conteo físico`;
			const FORMATO_INVALIDO =
				'Formato inválido. Escribe un número distinto de 0 (con + o -) y el motivo, por ejemplo: -1 conteo físico';

			function printerRow(overrides: { ip?: string; tipo?: string } = {}) {
				return DOMAINS.impresora.fields.map((f) => {
					if (f.id === 'ip') return overrides.ip ?? IP;
					if (f.id === 'tipo') return overrides.tipo ?? '';
					if (f.id === 'modelo') return 'HP-2055';
					return '';
				});
			}

			function ajusteFlow(overrides: Partial<FlowState> = {}): FlowState {
				return pendingStockFlow({ stockAccion: 'ajustar', key: IP, stockAjusteColor: 'azul', promptMessageId: 610, ...overrides });
			}

			it('the Ajustar stock button sends the IP force_reply prompt and stores a stock flow marked ajustar', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 603 } }));

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['kj'])));

				expect(bodyOf(0).text).toBe(STOCK_AJUSTAR_IP_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'stock', stockAccion: 'ajustar', promptMessageId: 603 }),
				);
			});

			it('a viewer tapping Ajustar stock gets an insufficient-role alert and no flow is stored', async () => {
				await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['kj'])), undefined, envWithRoles('333333333:viewer'));

				expect(putFlow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
			});

			it('resolving the printer offers color buttons with kx callbacks and the ajuste question, never writing', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow({ stockAccion: 'ajustar' }));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerRow({ tipo: 'COLOR' })] });

				await runWebhook(telegramReply(111111111, 1, IP, 601));

				expect(bodyOf(0).text).toBe(`¿Qué tóner ajustas en ${IP}?`);
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[{ text: 'Negro', callback_data: encodeCb(['kx', 'negro', IP]) }],
					[{ text: 'Azul', callback_data: encodeCb(['kx', 'azul', IP]) }],
					[{ text: 'Rosa', callback_data: encodeCb(['kx', 'rosa', IP]) }],
					[{ text: 'Amarillo', callback_data: encodeCb(['kx', 'amarillo', IP]) }],
					[{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }],
					[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
				]);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(adjustStock).not.toHaveBeenCalled();
				expect(addStock).not.toHaveBeenCalled();
				expect(consumeStock).not.toHaveBeenCalled();
			});

			it('tapping an ambiguous printer continues to the kx color buttons for it', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow({ stockAccion: 'ajustar' }));
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [printerRow({ ip: '172.16.1.099' }), printerRow({ ip: '172.16.2.099' })],
				});

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ap', 'k', '172.16.2.099'])));

				expect(bodyOf(0).text).toBe('¿Qué tóner ajustas en 172.16.2.099?');
				expect(bodyOf(0).reply_markup.inline_keyboard[0][0].callback_data).toBe(encodeCb(['kx', 'negro', '172.16.2.099']));
			});

			it('a viewer continuing an ambiguous ajuste pick gets an insufficient-role alert', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingStockFlow({ stockAccion: 'ajustar' }));

				await runWebhook(
					telegramCallback(333333333, 1, 60, encodeCb(['ap', 'k', '172.16.2.099'])),
					undefined,
					envWithRoles('333333333:viewer'),
				);

				expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
			});

			it('tapping a color (kx) shows the current stock in a force_reply prompt and stores the ajuste flow', async () => {
				vi.mocked(countAvailable).mockResolvedValue({ total: 3, hasAnyRecord: true });
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 610 } }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['kx', 'azul', IP])));

				expect(countAvailable).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, IP, 'azul');
				expect(bodyOf(0).text).toBe(AJUSTE_PROMPT(3));
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'stock', stockAccion: 'ajustar', key: IP, stockAjusteColor: 'azul', promptMessageId: 610 }),
				);
				expect(adjustStock).not.toHaveBeenCalled();
			});

			it('a viewer tapping a kx color gets an insufficient-role alert, no flow, no read', async () => {
				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['kx', 'azul', IP])), undefined, envWithRoles('333333333:viewer'));

				expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
				expect(putFlow).not.toHaveBeenCalled();
				expect(countAvailable).not.toHaveBeenCalled();
			});

			for (const invalid of ['-1', 'conteo físico', '0 conteo físico', '+0 error', 'abc conteo', '1.5 conteo', '+ conteo', '--1 conteo']) {
				it(`an invalid reply ("${invalid}") re-prompts with the format error, keeps the flow, writes nothing`, async () => {
					vi.mocked(getFlow).mockResolvedValue(ajusteFlow());
					vi.mocked(countAvailable).mockResolvedValue({ total: 3, hasAnyRecord: true });
					fetchSpy
						.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 900 } }))
						.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 611 } }));

					await runWebhook(telegramReply(111111111, 1, invalid, 610));

					expect(sentTexts()).toEqual([FORMATO_INVALIDO, AJUSTE_PROMPT(3)]);
					expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ kind: 'stock', stockAccion: 'ajustar', key: IP, stockAjusteColor: 'azul', promptMessageId: 611 }),
					);
					expect(clearFlow).not.toHaveBeenCalled();
					expect(adjustStock).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});
			}

			it('a delta that would leave the stock negative is rejected and re-prompted, keeping the flow, writing nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(ajusteFlow());
				vi.mocked(countAvailable).mockResolvedValue({ total: 1, hasAnyRecord: true });
				fetchSpy
					.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 900 } }))
					.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 612 } }));

				await runWebhook(telegramReply(111111111, 1, '-2 conteo físico', 610));

				expect(sentTexts()).toEqual(['No puedes dejar el stock en negativo: hay 1 de Azul.', AJUSTE_PROMPT(1)]);
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ stockAccion: 'ajustar', stockAjusteColor: 'azul', promptMessageId: 612 }),
				);
				expect(clearFlow).not.toHaveBeenCalled();
				expect(adjustStock).not.toHaveBeenCalled();
				expect(logAction).not.toHaveBeenCalled();
			});

			for (const [reply, after, signed, motivo] of [
				['-1 conteo físico', 2, '-1', 'conteo físico'],
				['  +2   llegó una caja  ', 5, '+2', 'llegó una caja'],
				['2 error de captura', 5, '+2', 'error de captura'],
				['-3 todo mal', 0, '-3', 'todo mal'],
			] as const) {
				it(`a valid reply ("${reply}") shows the exact confirm screen and stores delta + motivo, writing nothing yet`, async () => {
					vi.mocked(getFlow).mockResolvedValue(ajusteFlow());
					vi.mocked(countAvailable).mockResolvedValue({ total: 3, hasAnyRecord: true });

					await runWebhook(telegramReply(111111111, 1, reply, 610));

					expect(sentTexts()).toEqual([`Ajustar Azul de ${IP}: 3 → ${after} (${signed}). Motivo: ${motivo}. ¿Confirmas?`]);
					expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
						[
							{ text: 'Confirmar', callback_data: encodeCb(['y']) },
							{ text: '❌ Cancelar', callback_data: encodeCb(['x']) },
						],
					]);
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({
							kind: 'stock',
							stockAccion: 'ajustar',
							key: IP,
							stockAjusteColor: 'azul',
							stockAjusteDelta: Number(signed),
							stockAjusteMotivo: motivo,
						}),
					);
					expect(clearFlow).not.toHaveBeenCalled();
					expect(adjustStock).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});
			}

			it('Confirmar clears the flow before writing, so a double tap cannot apply the relative delta twice', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmedAjusteFlow());
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow() });
				vi.mocked(adjustStock).mockResolvedValue({ before: 3, after: 2 });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(vi.mocked(clearFlow).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(adjustStock).mock.invocationCallOrder[0]);
			});

			it('a forged kx callback with an unknown color is rejected before any read, flow or write', async () => {
				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['kx', 'verde', IP])));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ text: 'Color de tóner inválido.', show_alert: true });
				expect(putFlow).not.toHaveBeenCalled();
				expect(getGoogleAccessToken).not.toHaveBeenCalled();
				expect(adjustStock).not.toHaveBeenCalled();
			});

			function confirmedAjusteFlow(): FlowState {
				return ajusteFlow({ value: '-1 conteo físico', stockAjusteDelta: -1, stockAjusteMotivo: 'conteo físico' });
			}

			it('Confirmar applies the delta via adjustStock, logs the inventory adjustment, replies with before → after', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmedAjusteFlow());
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow() });
				vi.mocked(adjustStock).mockResolvedValue({ before: 3, after: 2 });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Ana' }));

				expect(adjustStock).toHaveBeenCalledTimes(1);
				expect(adjustStock).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
					ip: IP,
					modelo: 'HP-2055',
					color: 'azul',
					delta: -1,
					fecha: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
				});
				expect(logAction).toHaveBeenCalledTimes(1);
				expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
					userId: '111111111',
					userLabel: 'Ana (id:111111111)',
					action: 'editar',
					domain: 'stock',
					key: IP,
					detail: 'Ajuste de inventario HP-2055 azul: 3 → 2 (-1). Motivo: conteo físico',
				});
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(bodyOf(0).text).toBe(`Ajusté Azul de ${IP}: 3 → 2.`);
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
				expect(addStock).not.toHaveBeenCalled();
				expect(consumeStock).not.toHaveBeenCalled();
			});

			it('a positive delta is logged with an explicit + sign', async () => {
				vi.mocked(getFlow).mockResolvedValue(ajusteFlow({ value: '+2 caja', stockAjusteDelta: 2, stockAjusteMotivo: 'caja' }));
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow() });
				vi.mocked(adjustStock).mockResolvedValue({ before: 0, after: 2 });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(logAction).toHaveBeenCalledWith(
					'fake-access-token',
					testEnv.SHEET_ID,
					expect.objectContaining({ detail: 'Ajuste de inventario HP-2055 azul: 0 → 2 (+2). Motivo: caja' }),
				);
				expect(bodyOf(0).text).toBe(`Ajusté Azul de ${IP}: 0 → 2.`);
			});

			it('when adjustStock refuses at confirm time (stock changed meanwhile), tells the user nothing changed and logs nothing', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmedAjusteFlow());
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow() });
				vi.mocked(adjustStock).mockResolvedValue(false);

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(adjustStock).toHaveBeenCalledTimes(1);
				expect(logAction).not.toHaveBeenCalled();
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(bodyOf(0).text).toBe(`No pude ajustar Azul de ${IP}: el stock quedaría en negativo. No cambié nada.`);
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
			});

			it('a viewer pressing Confirmar gets an insufficient-role alert and nothing is written', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmedAjusteFlow());

				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

				expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
				expect(adjustStock).not.toHaveBeenCalled();
				expect(logAction).not.toHaveBeenCalled();
			});

			it('❌ Cancelar on the confirm screen clears the flow without writing', async () => {
				vi.mocked(getFlow).mockResolvedValue(confirmedAjusteFlow());

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['x'])));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()[0]).toBe('Creación cancelada.');
				expect(adjustStock).not.toHaveBeenCalled();
				expect(logAction).not.toHaveBeenCalled();
			});

			it('replying "cancelar" at the delta step clears the flow without writing', async () => {
				vi.mocked(getFlow).mockResolvedValue(ajusteFlow());

				await runWebhook(telegramReply(111111111, 1, 'cancelar', 610));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()).toEqual(['Creación cancelada.']);
				expect(adjustStock).not.toHaveBeenCalled();
				expect(countAvailable).not.toHaveBeenCalled();
			});
		});
	});

	describe('Reportes', () => {
		const REPORTES_ACTUALIZAR_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora para actualizar su reporte:';

		it('the domain menu includes a "Reportes" button', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/menu'));

			const rows = bodyOf(0).reply_markup.inline_keyboard;
			expect(rows.flat()).toContainEqual({ text: '📋 Reportes', callback_data: encodeCb(['d', 'r']), style: 'primary' });
		});

		it('tapping it opens a 3-action selector (Listar reportes/Actualizar reporte/Crear reporte), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['d', 'r'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
				[
					{ text: 'Listar reportes', callback_data: encodeCb(['rl']) },
					{ text: 'Actualizar reporte', callback_data: encodeCb(['ru']) },
				],
				[{ text: 'Crear reporte', callback_data: encodeCb(['rn']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('a viewer only sees Listar reportes, not Actualizar reporte or Crear reporte', async () => {
			await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['d', 'r'])), undefined, envWithRoles('333333333:viewer'));

			const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
			expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Listar reportes']);
		});

		describe('Listar reportes', () => {
			it('/lr and the button both open the estado picker first, without fetching any report', async () => {
				await runWebhook(telegramUpdate(111111111, 1, '/lr'));

				expect(findAllReports).not.toHaveBeenCalled();
				expect(getGoogleAccessToken).not.toHaveBeenCalled();
				expect(bodyOf(0).text).toBe('¿Qué reportes quieres ver?');
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[
						{ text: 'Pendientes', callback_data: encodeCb(['rp', '1', 'p']) },
						{ text: 'En proceso', callback_data: encodeCb(['rp', '1', 'i']) },
						{ text: 'Cerrados', callback_data: encodeCb(['rp', '1', 'c']) },
						{ text: 'Todos', callback_data: encodeCb(['rp', '1', 't']) },
					],
					[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
				]);
			});

			it('picking Todos shows every report, most-recent-first', async () => {
				vi.mocked(findAllReports).mockResolvedValue([
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
					['2026-09-02', '172.16.1.099', 'tinta', 'azul', 'd2', 'entregado', '2026-09-02', 'P1', '2026-09-03', ''],
				]);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 't'])));

				const text = bodyOf(0).text;
				expect(text.indexOf('172.16.1.099')).toBeLessThan(text.indexOf('172.16.1.028'));
			});

			it('a limpieza/correctivo row (blank COLOR) shows its DESCRIPCION instead of a blank dash', async () => {
				vi.mocked(findAllReports).mockResolvedValue([
					['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF presenta fallas', 'pendiente', '', '', '', ''],
				]);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 't'])));

				const text = bodyOf(0).text;
				expect(text).toContain('ADF presenta fallas');
				expect(text).not.toContain('—  —');
			});

			it('prefixes each line with its # REPORTE PROVEEDOR when present, and omits it cleanly when blank', async () => {
				vi.mocked(findAllReports).mockResolvedValue([
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
					['2026-09-02', '172.16.1.099', 'tinta', 'azul', 'd2', 'entregado', '2026-09-02', 'P123', '2026-09-03', ''],
				]);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 't'])));

				const lines = bodyOf(0).text.split('\n');
				expect(lines).toContain('#P123 — 2026-09-02 — 172.16.1.099 — azul — entregado');
				expect(lines).toContain('2026-09-01 — 172.16.1.028 — negro — pendiente de pedido');
				expect(bodyOf(0).text).not.toMatch(/#\s*—/);
			});

			const MIXED_REPORTS = [
				['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
				['2026-09-02', '172.16.1.099', 'tinta', 'azul', 'd2', 'entregado', '2026-09-02', 'P1', '2026-09-03', ''],
				['2026-09-03', '172.16.1.050', 'correctivo', '', 'ADF presenta fallas', 'en proceso', '', 'C7', '', ''],
				['2026-09-04', '172.16.1.060', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'cerrado', '', 'L9', '', ''],
				['2026-09-05', '172.16.1.070', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'Pendiente ', '', 'L10', '', ''],
				['2026-09-06', '172.16.1.080', 'tinta', 'rosa', 'd3', 'Entregado', '2026-09-06', 'P2', '2026-09-07', ''],
				['2026-09-07', '172.16.1.090', 'tinta', 'negro', 'd4', 'esperando entrega', '2026-09-07', 'P3', '', ''],
			];

			it('the listing keeps the filter buttons below it (active one marked) so switching needs no trip back', async () => {
				vi.mocked(findAllReports).mockResolvedValue(MIXED_REPORTS);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 't'])));

				const rows = bodyOf(0).reply_markup.inline_keyboard;
				expect(rows.slice(-2)).toEqual([
					[
						{ text: 'Pendientes', callback_data: encodeCb(['rp', '1', 'p']) },
						{ text: 'En proceso', callback_data: encodeCb(['rp', '1', 'i']) },
						{ text: 'Cerrados', callback_data: encodeCb(['rp', '1', 'c']) },
						{ text: '• Todos', callback_data: encodeCb(['rp', '1', 't']) },
					],
					[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
				]);
			});

			it("filtering by Pendientes shows only ESTADO 'pendiente…' reports (case/space-insensitive) and marks the active filter", async () => {
				vi.mocked(findAllReports).mockResolvedValue(MIXED_REPORTS);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'p'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				const text = bodyOf(0).text;
				expect(text).toContain('pendientes');
				expect(text).toContain('172.16.1.028');
				expect(text).toContain('172.16.1.070');
				for (const ip of ['172.16.1.099', '172.16.1.050', '172.16.1.060', '172.16.1.080', '172.16.1.090']) {
					expect(text).not.toContain(ip);
				}
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-2)[0].text).toBe('• Pendientes');
			});

			it("filtering by En proceso shows only 'esperando entrega' and 'en proceso' reports", async () => {
				vi.mocked(findAllReports).mockResolvedValue(MIXED_REPORTS);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'i'])));

				const text = bodyOf(0).text;
				expect(text).toContain('en proceso — página 1 de 1');
				expect(text).toContain('172.16.1.050');
				expect(text).toContain('172.16.1.090');
				for (const ip of ['172.16.1.028', '172.16.1.099', '172.16.1.060', '172.16.1.070', '172.16.1.080']) {
					expect(text).not.toContain(ip);
				}
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-2)[1].text).toBe('• En proceso');
			});

			it("filtering by Cerrados shows both 'entregado' (tinta) and 'cerrado' (limpieza/correctivo) reports, case/space-insensitive", async () => {
				vi.mocked(findAllReports).mockResolvedValue(MIXED_REPORTS);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'c'])));

				const text = bodyOf(0).text;
				expect(text).toContain('cerrados');
				expect(text).toContain('172.16.1.099');
				expect(text).toContain('172.16.1.080');
				expect(text).toContain('172.16.1.060');
				for (const ip of ['172.16.1.028', '172.16.1.050', '172.16.1.070', '172.16.1.090']) {
					expect(text).not.toContain(ip);
				}
			});

			it("Pendientes never shows a report whose ESTADO merely starts with 'pendiente' but is something else", async () => {
				vi.mocked(findAllReports).mockResolvedValue([
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
					['2026-09-02', '172.16.1.111', 'limpieza', '', 'd', 'pendiente - cerrado', '', '', '', ''],
				]);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'p'])));

				expect(bodyOf(0).text).toContain('172.16.1.028');
				expect(bodyOf(0).text).not.toContain('172.16.1.111');
			});

			it("an old 'Entregados' button (filter 'e') now opens Cerrados", async () => {
				vi.mocked(findAllReports).mockResolvedValue(MIXED_REPORTS);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'e'])));

				const text = bodyOf(0).text;
				expect(text).toContain('172.16.1.060');
				expect(text).toContain('172.16.1.099');
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-2)[2].text).toBe('• Cerrados');
			});

			it('an empty filtered listing says so, still offering the filter buttons', async () => {
				vi.mocked(findAllReports).mockResolvedValue([MIXED_REPORTS[0]]);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'c'])));

				expect(bodyOf(0).text).toBe('No hay reportes cerrados.');
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-2).map((b: { text: string }) => b.text)).toEqual([
					'Pendientes',
					'En proceso',
					'• Cerrados',
					'Todos',
				]);
			});

			it('page nav keeps the active filter', async () => {
				const rows = Array.from({ length: 15 }, (_, i) => [
					`2026-08-${String(i + 1).padStart(2, '0')}`,
					'172.16.1.028',
					'tinta',
					'negro',
					'd',
					'pendiente de pedido',
					'',
					'',
					'',
					'',
				]);
				vi.mocked(findAllReports).mockResolvedValue(rows);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'p'])));

				// Report buttons come first (one per row), then the nav row.
				expect(bodyOf(0).reply_markup.inline_keyboard[10]).toContainEqual({ text: '▶', callback_data: encodeCb(['rp', '2', 'p']) });
			});

			it('tapping "Listar reportes" shows the same estado picker via editMessageText', async () => {
				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rl'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toBe('¿Qué reportes quieres ver?');
				expect(findAllReports).not.toHaveBeenCalled();
			});

			it('a viewer can list reportes (viewer+)', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/lr'), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['sendMessage']);
			});

			it('paginates 10 per page with prev/next nav', async () => {
				const rows = Array.from({ length: 15 }, (_, i) => [
					`2026-08-${String(i + 1).padStart(2, '0')}`,
					'172.16.1.028',
					'tinta',
					'negro',
					'd',
					'pendiente de pedido',
					'',
					'',
					'',
					'',
				]);
				vi.mocked(findAllReports).mockResolvedValue(rows);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '2'])));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(bodyOf(0).text).toContain('página 2 de 2');
			});
		});

		describe('Ficha del reporte (Listar → tocar un reporte)', () => {
			const VIEWER_ENV = envWithRoles('333333333:viewer');
			const TINTA_OPEN = ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'Tóner negro (Modelo: E1)', 'pendiente de pedido', '', '', '', ''];
			const TINTA_CLOSED = ['2026-09-02', '172.16.1.099', 'tinta', 'azul', 'd2', 'entregado', '2026-09-03', 'P1', '2026-09-04', ''];
			const LIMPIEZA_OPEN_NUM = ['2026-09-03', '172.16.1.050', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'en proceso', '2026-09-05', 'L7', '', 'llevar kit'];
			const CORRECTIVO_CLOSED = ['2026-09-04', '172.16.1.060', 'correctivo', '', 'ADF presenta fallas', 'cerrado', '2026-09-05', 'C9', '2026-09-06', 'Se cambió rodillo'];
			const CORRECTIVO_OPEN = ['2026-09-05', '172.16.1.070', 'correctivo', '', 'ADF presenta fallas', 'pendiente', '', '', '', ''];
			const CONCLUIDO = 'Ese reporte ya está concluido. No cambié nada.';

			function buttonsOf(callIndex: number) {
				return bodyOf(callIndex).reply_markup.inline_keyboard;
			}

			describe('listing', () => {
				it('each listed report is a button (label = its line) opening its card via rv:<row>:<page>:<filtro>, above nav/filters/menu', async () => {
					vi.mocked(findAllReports).mockResolvedValue([TINTA_OPEN, TINTA_CLOSED]);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 't'])));

					const rows = buttonsOf(0);
					expect(rows.slice(0, 2)).toEqual([
						[{ text: '#P1 — 2026-09-02 — 172.16.1.099 — azul — entregado', callback_data: encodeCb(['rv', '3', '1', 't']) }],
						[{ text: '2026-09-01 — 172.16.1.028 — negro — pendiente de pedido', callback_data: encodeCb(['rv', '2', '1', 't']) }],
					]);
					expect(rows).toHaveLength(4);
					expect(rows.at(-1)).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
				});

				it('a filtered page keeps each button pointing at its real sheet row and the active page/filter', async () => {
					vi.mocked(findAllReports).mockResolvedValue([TINTA_OPEN, TINTA_CLOSED, LIMPIEZA_OPEN_NUM]);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 'c'])));

					expect(buttonsOf(0)[0]).toEqual([
						{ text: '#P1 — 2026-09-02 — 172.16.1.099 — azul — entregado', callback_data: encodeCb(['rv', '3', '1', 'c']) },
					]);
				});

				it('a very long line is truncated in the button text, but the listing text keeps it whole', async () => {
					const longRow = ['2026-09-05', '172.16.1.070', 'correctivo', '', 'X'.repeat(80), 'pendiente', '', '', '', ''];
					vi.mocked(findAllReports).mockResolvedValue([longRow]);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '1', 't'])));

					const label = buttonsOf(0)[0][0].text as string;
					expect(label.length).toBeLessThanOrEqual(60);
					expect(label.endsWith('…')).toBe(true);
					expect(bodyOf(0).text).toContain('X'.repeat(80));
				});

				it('a viewer gets the report buttons too', async () => {
					vi.mocked(findAllReports).mockResolvedValue([TINTA_OPEN]);

					await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['rp', '1', 't'])), undefined, VIEWER_ENV);

					expect(buttonsOf(0)[0]).toEqual([
						{ text: '2026-09-01 — 172.16.1.028 — negro — pendiente de pedido', callback_data: encodeCb(['rv', '2', '1', 't']) },
					]);
				});
			});

			describe('card', () => {
				it('tinta, open, without # -> full detail + [Agregar # de reporte][Editar reporte], back to the same page/filter, Menú', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '2', '2', 'p'])));

					expect(getReporteRow).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 2);
					expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
					expect(bodyOf(0).text).toBe(
						[
							'Ficha del reporte',
							'Fecha: 2026-09-01',
							'IP: 172.16.1.028',
							'Tipo: tinta',
							'Color: negro',
							'Descripción: Tóner negro (Modelo: E1)',
							'Estado: pendiente de pedido',
							'# de reporte: (sin número)',
						].join('\n'),
					);
					expect(buttonsOf(0)).toEqual([
						[
							{ text: 'Agregar # de reporte', callback_data: encodeCb(['rva', '2']) },
							{ text: 'Editar reporte', callback_data: encodeCb(['rve', '2']) },
						],
						[{ text: '◀ Volver a la lista', callback_data: encodeCb(['rp', '2', 'p']) }],
						[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
					]);
				});

				it('limpieza, open, with # -> only [Editar reporte]; shows fecha de inicio and notas', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 4, row: LIMPIEZA_OPEN_NUM });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '4', '1', 't'])));

					expect(bodyOf(0).text).toBe(
						[
							'Ficha del reporte',
							'Fecha: 2026-09-03',
							'IP: 172.16.1.050',
							'Tipo: limpieza',
							'Descripción: Limpieza G. y Mantenimiento',
							'Estado: en proceso',
							'# de reporte: L7',
							'Fecha de inicio: 2026-09-05',
							'Notas: llevar kit',
						].join('\n'),
					);
					expect(buttonsOf(0)).toEqual([
						[{ text: 'Editar reporte', callback_data: encodeCb(['rve', '4']) }],
						[{ text: '◀ Volver a la lista', callback_data: encodeCb(['rp', '1', 't']) }],
						[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
					]);
				});

				it('correctivo, cerrado -> no edit buttons, says it is concluded', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 5, row: CORRECTIVO_CLOSED });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '5', '1', 'c'])));

					expect(bodyOf(0).text).toBe(
						[
							'Ficha del reporte',
							'Fecha: 2026-09-04',
							'IP: 172.16.1.060',
							'Tipo: correctivo',
							'Descripción: ADF presenta fallas',
							'Estado: cerrado',
							'# de reporte: C9',
							'Fecha de inicio: 2026-09-05',
							'Fecha de cierre: 2026-09-06',
							'Notas: Se cambió rodillo',
							'Reporte concluido: no se puede editar.',
						].join('\n'),
					);
					expect(buttonsOf(0)).toEqual([
						[{ text: '◀ Volver a la lista', callback_data: encodeCb(['rp', '1', 'c']) }],
						[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
					]);
				});

				it('tinta, entregado -> no edit buttons; shows levantamiento/entrega dates', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 3, row: TINTA_CLOSED });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '3', '1', 't'])));

					const text = bodyOf(0).text as string;
					expect(text).toContain('Fecha levantamiento: 2026-09-03');
					expect(text).toContain('Fecha entrega: 2026-09-04');
					expect(text.split('\n').at(-1)).toBe('Reporte concluido: no se puede editar.');
					expect(buttonsOf(0).flat().map((b: { text: string }) => b.text)).toEqual(['◀ Volver a la lista', '◀ Menú']);
				});

				it('a tinta report hand-set to "cerrado" also counts as concluded (no edit buttons)', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 3, row: [...TINTA_CLOSED.slice(0, 5), 'cerrado', ...TINTA_CLOSED.slice(6)] });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '3', '1', 't'])));

					expect(bodyOf(0).text).toContain('Reporte concluido: no se puede editar.');
					expect(buttonsOf(0).flat().map((b: { text: string }) => b.text)).toEqual(['◀ Volver a la lista', '◀ Menú']);
				});

				it('a hand-typed "Entregado " estado still counts as concluded', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 3, row: [...TINTA_CLOSED.slice(0, 5), ' Entregado ', ...TINTA_CLOSED.slice(6)] });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '3', '1', 't'])));

					expect(bodyOf(0).text).toContain('Reporte concluido: no se puede editar.');
					expect(buttonsOf(0).flat().map((b: { text: string }) => b.text)).toEqual(['◀ Volver a la lista', '◀ Menú']);
				});

				it('a viewer can open the card but sees no edit buttons', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });

					await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['rv', '2', '1', 't'])), undefined, VIEWER_ENV);

					expect(bodyOf(0).text).toContain('Estado: pendiente de pedido');
					expect(bodyOf(0).text).not.toContain('Reporte concluido');
					expect(buttonsOf(0).flat().map((b: { text: string }) => b.text)).toEqual(['◀ Volver a la lista', '◀ Menú']);
				});

				it('a report that no longer exists answers with an alert', async () => {
					vi.mocked(getReporteRow).mockResolvedValue(undefined);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rv', '9', '1', 't'])));

					expect(calledMethods()).toEqual(['answerCallbackQuery']);
					expect(bodyOf(0)).toMatchObject({ text: 'No encontré ese reporte.', show_alert: true });
				});

				it('"◀ Volver a la lista" (rp:<page>:<filtro>) re-renders that same page and filter', async () => {
					const rows = Array.from({ length: 15 }, (_, i) => [`2026-08-${String(i + 1).padStart(2, '0')}`, '172.16.1.028', 'tinta', 'negro', 'd', 'pendiente de pedido', '', '', '', '']);
					vi.mocked(findAllReports).mockResolvedValue(rows);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rp', '2', 'p'])));

					expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
					expect(bodyOf(0).text).toContain('Reportes pendientes — página 2 de 2');
					expect(buttonsOf(0).at(-2).find((b: { text: string }) => b.text.startsWith('•')).text).toBe('• Pendientes');
				});
			});

			describe('role gate on edit callbacks (forged by a viewer)', () => {
				it.each([
					['rva', ['rva', '2']],
					['rve', ['rve', '2']],
					['rvf', ['rvf', '2', 'd']],
					['rvc', ['rvc', '2', 'azul']],
				])('%s is rejected for a viewer: no read, no flow, no write, no audit', async (_kind, parts) => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });

					await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(parts)), undefined, VIEWER_ENV);

					expect(calledMethods()).toEqual(['answerCallbackQuery']);
					expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
					expect(getReporteRow).not.toHaveBeenCalled();
					expect(putFlow).not.toHaveBeenCalled();
					expect(updateReporteCampo).not.toHaveBeenCalled();
					expect(recordNumeroReporte).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});
			});

			describe('Agregar # de reporte from the card (rva)', () => {
				it('on an open report without # asks the number (force_reply) and stores a reporte/numero flow for that row, no write', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 6, row: CORRECTIVO_OPEN });
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 920 } }));

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rva', '6'])));

					expect(getReporteRow).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 6);
					expect(bodyOf(0).text).toBe('Escribe el # de reporte:');
					expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ kind: 'reporte', reporteStage: 'numero', reporteRowNumber: 6, key: '172.16.1.070', promptMessageId: 920 }),
					);
					expect(recordNumeroReporte).not.toHaveBeenCalled();
				});

				it('tinta at "pendiente de pedido": typed # -> confirm -> writes only H (recordNumeroReporte), never the levantamiento', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 921 } }));
					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rva', '2'])));
					const stored = vi.mocked(putFlow).mock.calls[0][2] as FlowState;
					expect(stored).toMatchObject({ kind: 'reporte', reporteStage: 'numero', reporteRowNumber: 2, key: '172.16.1.028' });

					vi.mocked(getFlow).mockResolvedValue(stored);
					await runWebhook(telegramReply(111111111, 1, 'R-77', 921));
					const withValue = vi.mocked(putFlow).mock.calls[1][2] as FlowState;
					expect(withValue.value).toBe('R-77');

					vi.mocked(getFlow).mockResolvedValue(withValue);
					await runWebhook(telegramCallback(111111111, 1, 78, encodeCb(['y']), { first_name: 'Ana' }));

					expect(recordNumeroReporte).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 2, 'R-77');
					expect(recordLevantamiento).not.toHaveBeenCalled();
					expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						userId: '111111111',
						userLabel: 'Ana (id:111111111)',
						action: 'editar',
						domain: 'reportes',
						key: '172.16.1.028',
						detail: '# de reporte: R-77',
					});
					expect(sentTexts()).toContain('Agregué el # de reporte R-77 al reporte de 172.16.1.028.');
				});

				it('afterwards the levantamiento skips the number question (uses the stored #)', async () => {
					vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
					vi.mocked(findOpenReportsByIp).mockResolvedValue([{ rowNumber: 2, row: [...TINTA_OPEN.slice(0, 7), 'R-77', '', ''] }]);

					await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

					expect(sentTexts()).toEqual(['¿Registrar levantamiento del reporte de 172.16.1.028 (negro)? # Reporte proveedor: R-77']);
				});

				it('a closed report is refused: no flow, no write, no audit', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 5, row: [...CORRECTIVO_CLOSED.slice(0, 7), '', ...CORRECTIVO_CLOSED.slice(8)] });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rva', '5'])));

					expect(sentTexts()[0]).toBe(CONCLUIDO);
					expect(putFlow).not.toHaveBeenCalled();
					expect(recordNumeroReporte).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});

				it('a report that already has a # is refused (never a second number)', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 4, row: LIMPIEZA_OPEN_NUM });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rva', '4'])));

					expect(sentTexts()[0]).toBe('Ese reporte ya tiene # de reporte.');
					expect(putFlow).not.toHaveBeenCalled();
					expect(recordNumeroReporte).not.toHaveBeenCalled();
				});
			});

			describe('Editar reporte (rve → rvf → rvc / text + confirm)', () => {
				it('tinta: field picker offers Color, Descripción, Notas', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rve', '2'])));

					expect(bodyOf(0).text).toBe('¿Qué quieres editar del reporte de 172.16.1.028?');
					expect(buttonsOf(0)).toEqual([
						[
							{ text: 'Color', callback_data: encodeCb(['rvf', '2', 'c']) },
							{ text: 'Descripción', callback_data: encodeCb(['rvf', '2', 'd']) },
							{ text: 'Notas', callback_data: encodeCb(['rvf', '2', 'n']) },
						],
						[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
					]);
					expect(putFlow).not.toHaveBeenCalled();
				});

				it('limpieza/correctivo: field picker offers only Descripción and Notas', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 6, row: CORRECTIVO_OPEN });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rve', '6'])));

					expect(buttonsOf(0)[0].map((b: { text: string }) => b.text)).toEqual(['Descripción', 'Notas']);
				});

				it('a closed report is refused at the picker', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 3, row: TINTA_CLOSED });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rve', '3'])));

					expect(sentTexts()[0]).toBe(CONCLUIDO);
				});

				it('Color on a B/N printer offers only Negro (rvc:<row>:<color>)', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });
					const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
					const printer = Array(DOMAINS.impresora.fields.length).fill('');
					printer[0] = '172.16.1.028';
					printer[tipoIndex] = 'B/N';
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 3, row: printer });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvf', '2', 'c'])));

					expect(bodyOf(0).text).toBe('Color actual: negro. Elige el nuevo color del reporte de 172.16.1.028:');
					expect(buttonsOf(0)).toEqual([
						[{ text: 'Negro', callback_data: encodeCb(['rvc', '2', 'negro']) }],
						[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
					]);
				});

				it('a forged rvc with a non-negro color on a B/N printer is refused with no write', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });
					const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
					const printer = Array(DOMAINS.impresora.fields.length).fill('');
					printer[0] = '172.16.1.028';
					printer[tipoIndex] = 'B/N';
					vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 3, row: printer });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvc', '2', 'amarillo'])));

					expect(bodyOf(0)).toMatchObject({ text: 'Ese color no aplica a una impresora B/N.', show_alert: true });
					expect(updateReporteCampo).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});

				it('Color on a COLOR (or unknown) printer offers all four colors', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });
					vi.mocked(findRowByKey).mockResolvedValue(null);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvf', '2', 'c'])));

					expect(buttonsOf(0).flat().map((b: { text: string }) => b.text)).toEqual(['Negro', 'Azul', 'Rosa', 'Amarillo', '◀ Menú']);
				});

				it('Color is not offered for limpieza/correctivo (forged rvf:c refused, no write)', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 6, row: CORRECTIVO_OPEN });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvf', '6', 'c'])));

					expect(bodyOf(0)).toMatchObject({ text: 'Ese campo no aplica a este reporte.', show_alert: true });
					expect(updateReporteCampo).not.toHaveBeenCalled();
				});

				it('tapping a color writes only COLOR (updateReporteCampo color) and audits "Color: <anterior> → <nuevo>"', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });
					vi.mocked(updateReporteCampo).mockResolvedValue({ anterior: 'negro' });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvc', '2', 'azul']), { first_name: 'Ana' }));

					expect(updateReporteCampo).toHaveBeenCalledTimes(1);
					expect(updateReporteCampo).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 2, 'color', 'azul');
					expect(recordNumeroReporte).not.toHaveBeenCalled();
					expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						userId: '111111111',
						userLabel: 'Ana (id:111111111)',
						action: 'editar',
						domain: 'reportes',
						key: '172.16.1.028',
						detail: 'Color: negro → azul',
					});
					expect(sentTexts()[0]).toBe('Actualicé el color del reporte de 172.16.1.028: negro → azul.');
				});

				it('tapping the same color writes nothing', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvc', '2', 'negro'])));

					expect(sentTexts()[0]).toBe('El color ya es negro. No cambié nada.');
					expect(updateReporteCampo).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});

				it('a color tap on a report that closed meanwhile is refused: no write, no audit', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: [...TINTA_OPEN.slice(0, 5), 'entregado', ...TINTA_OPEN.slice(6)] });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvc', '2', 'azul'])));

					expect(sentTexts()[0]).toBe(CONCLUIDO);
					expect(updateReporteCampo).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
				});

				it('a color write refused by the sheet re-check (race) tells the user nothing changed, no audit', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 2, row: TINTA_OPEN });
					vi.mocked(updateReporteCampo).mockResolvedValue(null);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvc', '2', 'azul'])));

					expect(sentTexts()[0]).toBe(CONCLUIDO);
					expect(logAction).not.toHaveBeenCalled();
				});

				it.each([
					['d', 'descripcion', 'Descripción actual: ADF presenta fallas\nEscribe la nueva descripción:'],
					['n', 'notas', 'Notas actuales: (vacío)\nEscribe las nuevas notas:'],
				])('rvf:%s sends a force_reply with the current value and stores a reporte/editar flow', async (cb, campo, prompt) => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 6, row: CORRECTIVO_OPEN });
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 930 } }));

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvf', '6', cb])));

					expect(bodyOf(0).text).toBe(prompt);
					expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({
							kind: 'reporte',
							reporteStage: 'editar',
							reporteEditCampo: campo,
							reporteRowNumber: 6,
							key: '172.16.1.070',
							promptMessageId: 930,
						}),
					);
					expect(updateReporteCampo).not.toHaveBeenCalled();
				});

				it('rvf on a closed report is refused, no flow', async () => {
					vi.mocked(getReporteRow).mockResolvedValue({ rowNumber: 5, row: CORRECTIVO_CLOSED });

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rvf', '5', 'n'])));

					expect(sentTexts()[0]).toBe(CONCLUIDO);
					expect(putFlow).not.toHaveBeenCalled();
				});

				function editarFlow(overrides: Partial<FlowState> = {}) {
					return pendingReporteFlow({
						key: '172.16.1.070',
						reporteStage: 'editar',
						reporteEditCampo: 'descripcion',
						reporteRowNumber: 6,
						reporteColor: '',
						promptMessageId: 930,
						...overrides,
					});
				}

				it('a typed descripción shows a Confirmar/Cancelar summary, no write yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(editarFlow());

					await runWebhook(telegramReply(111111111, 1, '  Falla en fusor ', 930));

					expect(sentTexts()).toEqual(['¿Cambiar la descripción del reporte de 172.16.1.070 a "Falla en fusor"?']);
					expect(buttonsOf(0)[0]).toEqual([
						{ text: 'Confirmar', callback_data: encodeCb(['y']) },
						{ text: 'Cancelar', callback_data: encodeCb(['x']) },
					]);
					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'Falla en fusor' }));
					expect(updateReporteCampo).not.toHaveBeenCalled();
				});

				it('an empty text is rejected and the flow kept', async () => {
					vi.mocked(getFlow).mockResolvedValue(editarFlow({ reporteEditCampo: 'notas' }));

					await runWebhook(telegramReply(111111111, 1, '   ', 930));

					expect(sentTexts()).toEqual(['Escribe las nuevas notas.']);
					expect(putFlow).not.toHaveBeenCalled();
				});

				it.each([
					['descripcion', 'ADF presenta fallas', 'Falla en fusor', 'Descripción: ADF presenta fallas → Falla en fusor', 'Actualicé la descripción del reporte de 172.16.1.070: ADF presenta fallas → Falla en fusor.'],
					['notas', '', 'Llamar antes', 'Notas: (vacío) → Llamar antes', 'Actualicé las notas del reporte de 172.16.1.070: (vacío) → Llamar antes.'],
				] as const)('Confirmar writes only %s (updateReporteCampo) and audits the change', async (campo, anterior, nuevo, detail, reply) => {
					vi.mocked(getFlow).mockResolvedValue(editarFlow({ reporteEditCampo: campo, value: nuevo }));
					vi.mocked(updateReporteCampo).mockResolvedValue({ anterior });

					await runWebhook(telegramCallback(111111111, 1, 78, encodeCb(['y']), { first_name: 'Ana' }));

					expect(updateReporteCampo).toHaveBeenCalledTimes(1);
					expect(updateReporteCampo).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 6, campo, nuevo);
					for (const fn of [recordNumeroReporte, recordLevantamiento, recordEntrega, recordInicio, recordCierre]) {
						expect(fn).not.toHaveBeenCalled();
					}
					expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						userId: '111111111',
						userLabel: 'Ana (id:111111111)',
						action: 'editar',
						domain: 'reportes',
						key: '172.16.1.070',
						detail,
					});
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toBe(reply);
				});

				it('Confirmar on a report that closed meanwhile is refused: no audit, flow cleared', async () => {
					vi.mocked(getFlow).mockResolvedValue(editarFlow({ value: 'Falla en fusor' }));
					vi.mocked(updateReporteCampo).mockResolvedValue(null);

					await runWebhook(telegramCallback(111111111, 1, 78, encodeCb(['y'])));

					expect(logAction).not.toHaveBeenCalled();
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toBe(CONCLUIDO);
				});

				it('a viewer cannot confirm an edit (role re-checked at confirm time)', async () => {
					vi.mocked(getFlow).mockResolvedValue(editarFlow({ value: 'Falla en fusor' }));

					await runWebhook(telegramCallback(333333333, 1, 78, encodeCb(['y'])), undefined, VIEWER_ENV);

					expect(updateReporteCampo).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});
			});
		});

		describe('Actualizar reporte', () => {
			it('/ur and the button both send the same force_reply prompt', async () => {
				await runWebhook(telegramUpdate(111111111, 1, '/ur'));

				expect(bodyOf(0).text).toBe(REPORTES_ACTUALIZAR_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
			});

			it('a viewer typing /ur gets the insufficient-role message', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/ur'), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
			});

			it('an unknown printer identifier reports not found, no report lookup attempted', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramReply(111111111, 1, '10.0.0.99', 501, REPORTES_ACTUALIZAR_PROMPT));

				expect(sentTexts()[0]).toContain('10.0.0.99');
				expect(findOpenReportsByIp).not.toHaveBeenCalled();
			});

			it('an ambiguous identifier offers the matching printers as buttons; tapping one looks up its open reports', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.099'], ['172.16.2.099']] });
				vi.mocked(findOpenReportsByIp).mockResolvedValue([]);

				await runWebhook(telegramReply(111111111, 1, '099', 501, REPORTES_ACTUALIZAR_PROMPT));

				const callbacks = bodyOf(0).reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
				expect(callbacks).toEqual([encodeCb(['ap', 'ru', '172.16.1.099']), encodeCb(['ap', 'ru', '172.16.2.099']), encodeCb(['m'])]);

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ap', 'ru', '172.16.2.099'])));
				expect(findOpenReportsByIp).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, '172.16.2.099');
			});

			it('a printer with zero open reports is told nothing is pending, no flow started', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
				vi.mocked(findOpenReportsByIp).mockResolvedValue([]);

				await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

				expect(sentTexts()[0]).toContain('172.16.1.028');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('exactly one open report in "pendiente de pedido" prompts for the proveedor report number', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
				vi.mocked(findOpenReportsByIp).mockResolvedValue([
					{ rowNumber: 5, row: ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''] },
				]);
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 701 } }));

				await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

				expect(sentTexts()).toEqual(['Escribe el # de reporte del proveedor:']);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({
						kind: 'reporte',
						reporteStage: 'levantamiento',
						reporteRowNumber: 5,
						reporteColor: 'negro',
						key: '172.16.1.028',
					}),
				);
			});

			it('a "pendiente de pedido" tinta report that already has a # de reporte skips the question and goes straight to the levantamiento summary', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
				vi.mocked(findOpenReportsByIp).mockResolvedValue([
					{ rowNumber: 5, row: ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', 'PROV-5', '', ''] },
				]);

				await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

				expect(sentTexts()).toEqual(['¿Registrar levantamiento del reporte de 172.16.1.028 (negro)? # Reporte proveedor: PROV-5']);
				expect(bodyOf(0).reply_markup.inline_keyboard[0]).toEqual([
					{ text: 'Confirmar', callback_data: encodeCb(['y']) },
					{ text: 'Cancelar', callback_data: encodeCb(['x']) },
				]);
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'reporte', reporteStage: 'levantamiento', reporteRowNumber: 5, value: 'PROV-5' }),
				);
				expect(recordLevantamiento).not.toHaveBeenCalled();
			});

			it('exactly one open report in "esperando entrega" shows the fecha-de-hoy decision screen (no typing yet)', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
				vi.mocked(findOpenReportsByIp).mockResolvedValue([
					{
						rowNumber: 5,
						row: ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'esperando entrega', '2026-09-02', 'PROV-1', '', ''],
					},
				]);

				await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

				expect(bodyOf(0).text).toContain('Fecha de entrega');
				expect(bodyOf(0).text).toContain('(hoy)');
				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Usar hoy', 'Escribir otra fecha', '❌ Cancelar', '◀ Menú']);
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'reporte', reporteStage: 'entrega', reporteRowNumber: 5 }),
				);
			});

			it('2+ open reports show a pick list, one per color, and no flow is started yet', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
				vi.mocked(findOpenReportsByIp).mockResolvedValue([
					{ rowNumber: 5, row: ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''] },
					{ rowNumber: 6, row: ['2026-09-01', '172.16.1.028', 'tinta', 'azul', 'd2', 'esperando entrega', '2026-09-02', 'P1', '', ''] },
				]);

				await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(
					expect.arrayContaining([expect.stringContaining('negro'), expect.stringContaining('azul')]),
				);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('tapping a report from the pick list continues to the right capture step', async () => {
				vi.mocked(findOpenReportsByIp).mockResolvedValue([
					{ rowNumber: 6, row: ['2026-09-01', '172.16.1.028', 'tinta', 'azul', 'd2', 'esperando entrega', '2026-09-02', 'P1', '', ''] },
				]);

				await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rr', '172.16.1.028', '6'])));

				expect(bodyOf(0).text).toContain('Fecha de entrega');
			});

			it('replying "cancelar" at either capture step clears the flow', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow());

				await runWebhook(telegramReply(111111111, 1, 'cancelar', 701));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(sentTexts()).toEqual(['Actualización cancelada.']);
			});

			it('an invalid entrega date is rejected, no confirm step', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'entrega' }));

				await runWebhook(telegramReply(111111111, 1, 'not-a-date', 701));

				expect(sentTexts()[0]).toContain('inválida');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a valid levantamiento reply shows a Confirmar/Cancelar summary and does not write yet', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'levantamiento' }));

				await runWebhook(telegramReply(111111111, 1, 'PROV-9', 701));

				expect(recordLevantamiento).not.toHaveBeenCalled();
				const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
			});

			it("Confirmar on levantamiento calls recordLevantamiento with today's date, logs audit, clears the flow", async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'levantamiento', value: 'PROV-9' }));

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(recordLevantamiento).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 5, {
					fecha: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
					numeroReporteProveedor: 'PROV-9',
				});
				expect(logAction).toHaveBeenCalledWith(
					'fake-access-token',
					testEnv.SHEET_ID,
					expect.objectContaining({ action: 'editar', domain: 'reportes' }),
				);
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			});

			it('Confirmar on entrega calls recordEntrega and addStock (no getReporteRow lookup), and replies with IP, DIRECCIÓN and the entrega date', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'entrega', value: '2026-09-10', reporteColor: 'negro' }));
				const printerRow = DOMAINS.impresora.fields.map((f) =>
					f.id === 'ip' ? '172.16.1.028' : f.id === 'modelo' ? 'HP-2055' : f.id === 'direccion' ? 'Piso 3' : 'x',
				);
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 2, row: printerRow });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

				expect(recordEntrega).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 5, { fecha: '2026-09-10' });
				expect(addStock).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
					ip: '172.16.1.028',
					modelo: 'HP-2055',
					color: 'negro',
					cantidad: 1,
					fecha: '2026-09-10',
				});
				const text = sentTexts()[0];
				expect(text).toContain('172.16.1.028');
				expect(text).toContain('Piso 3');
				expect(text).toContain('2026-09-10');
				expect(bodyOf(0).reply_markup.inline_keyboard.flat()).toEqual([{ text: '◀ Menú', callback_data: encodeCb(['m']) }]);
			});

			it('a viewer cannot confirm (role re-checked at confirm time, defense in depth)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'levantamiento', value: 'PROV-9' }));

				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

				expect(recordLevantamiento).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true });
			});

			describe('"Agregar # de reporte" (open report with a blank # de reporte)', () => {
				it('is not offered when the open report already has a # de reporte', async () => {
					vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
					vi.mocked(findOpenReportsByIp).mockResolvedValue([
						{ rowNumber: 9, row: ['2026-09-01', '172.16.1.028', 'limpieza', '', 'L', 'pendiente', '', 'R-001', '', ''] },
					]);

					await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

					const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
					expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Usar hoy', 'Escribir otra fecha', '❌ Cancelar', '◀ Menú']);
				});

				it('is offered (kind ra) when the open report has a blank # de reporte', async () => {
					vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
					vi.mocked(findOpenReportsByIp).mockResolvedValue([
						{ rowNumber: 9, row: ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF', 'en proceso', '2026-09-02', '  ', '', ''] },
					]);

					await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

					expect(bodyOf(0).reply_markup.inline_keyboard).toContainEqual([
						{ text: 'Agregar # de reporte', callback_data: encodeCb(['ra']) },
					]);
				});

				it('tapping it sends the # de reporte force_reply and moves the flow to stage numero, no write', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', reporteColor: '', promptMessageId: 0 }));
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 710 } }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ra'])));

					expect(bodyOf(0).text).toBe('Escribe el # de reporte:');
					expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ kind: 'reporte', reporteStage: 'numero', reporteRowNumber: 5, promptMessageId: 710 }),
					);
					expect(recordNumeroReporte).not.toHaveBeenCalled();
				});

				it('tapping it with no open reporte flow is rejected as expired, nothing stored', async () => {
					vi.mocked(getFlow).mockResolvedValue(null);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['ra'])));

					expect(putFlow).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ text: 'La edición expiró, vuelve a empezar.', show_alert: true });
				});

				it('a viewer tapping it gets an insufficient-role alert, nothing stored', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', reporteColor: '' }));

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['ra'])), undefined, envWithRoles('333333333:viewer'));

					expect(putFlow).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
				});

				it('a typed number shows a Confirmar/Cancelar summary, no write yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'numero', reporteColor: '' }));

					await runWebhook(telegramReply(111111111, 1, ' R-010 ', 701));

					expect(sentTexts()).toEqual(['¿Agregar el # de reporte R-010 al reporte de 172.16.1.028?']);
					expect(bodyOf(0).reply_markup.inline_keyboard[0].map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'R-010' }));
					expect(recordNumeroReporte).not.toHaveBeenCalled();
				});

				it('an empty number is rejected, no flow change', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'numero', reporteColor: '' }));

					await runWebhook(telegramReply(111111111, 1, '   ', 701));

					expect(sentTexts()).toEqual(['Escribe el # de reporte.']);
					expect(putFlow).not.toHaveBeenCalled();
				});

				it('Confirmar writes only the # de reporte (recordNumeroReporte), audits it as editar, clears the flow', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'numero', reporteColor: '', value: 'R-010' }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Ana' }));

					expect(recordNumeroReporte).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 5, 'R-010');
					expect(recordLevantamiento).not.toHaveBeenCalled();
					expect(recordEntrega).not.toHaveBeenCalled();
					expect(recordInicio).not.toHaveBeenCalled();
					expect(recordCierre).not.toHaveBeenCalled();
					expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						userId: '111111111',
						userLabel: 'Ana (id:111111111)',
						action: 'editar',
						domain: 'reportes',
						key: '172.16.1.028',
						detail: '# de reporte: R-010',
					});
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toBe('Agregué el # de reporte R-010 al reporte de 172.16.1.028.');
				});

				it('Confirmar when the report already got a number or closed meanwhile writes nothing, audits nothing', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'numero', reporteColor: '', value: 'R-010' }));
					vi.mocked(recordNumeroReporte).mockResolvedValue(false);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(logAction).not.toHaveBeenCalled();
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toBe('Ese reporte ya tiene # de reporte o ya no está abierto. No cambié nada.');
				});

				it('a viewer cannot confirm it (role re-checked at confirm time)', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'numero', reporteColor: '', value: 'R-010' }));

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

					expect(recordNumeroReporte).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});
			});

			describe('limpieza/correctivo lifecycle (inicio -> cierre), generalized from tinta', () => {
				it('exactly one open correctivo report in "pendiente" shows the fecha-de-hoy decision screen', async () => {
					vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
					vi.mocked(findOpenReportsByIp).mockResolvedValue([
						{ rowNumber: 9, row: ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF presenta fallas', 'pendiente', '', '', '', ''] },
					]);

					await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

					expect(bodyOf(0).text).toContain('Fecha de inicio');
					const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
					expect(buttons.map((b: { text: string }) => b.text)).toEqual([
						'Usar hoy',
						'Escribir otra fecha',
						'Agregar # de reporte',
						'❌ Cancelar',
						'◀ Menú',
					]);
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ kind: 'reporte', reporteStage: 'inicio', reporteRowNumber: 9, key: '172.16.1.028' }),
					);
				});

				it('exactly one open limpieza report in "en proceso" shows the fecha-de-hoy decision screen for cierre', async () => {
					vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
					vi.mocked(findOpenReportsByIp).mockResolvedValue([
						{
							rowNumber: 9,
							row: ['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'en proceso', '2026-09-05', '', '', ''],
						},
					]);

					await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

					expect(bodyOf(0).text).toContain('Fecha de cierre');
					const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
					expect(buttons.map((b: { text: string }) => b.text)).toEqual([
						'Usar hoy',
						'Escribir otra fecha',
						'Agregar # de reporte',
						'❌ Cancelar',
						'◀ Menú',
					]);
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({ kind: 'reporte', reporteStage: 'cierre', reporteRowNumber: 9, key: '172.16.1.028' }),
					);
				});

				describe('inicio: "Usar hoy" / "Escribir otra fecha"', () => {
					it('tapping "Usar hoy" shows the Confirmar/Cancelar summary with today\'s date, no write yet', async () => {
						vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', reporteColor: '' }));

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rh'])));

						expect(recordInicio).not.toHaveBeenCalled();
						expect(bodyOf(0).text).toMatch(/\d{4}-\d{2}-\d{2}/);
						const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
						expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
					});

					it('tapping "Escribir otra fecha" sends the manual date force_reply, no write yet', async () => {
						vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', reporteColor: '' }));
						fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 702 } }));

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rf'])));

						expect(bodyOf(0).text).toBe('Escribe la fecha de inicio (visita del técnico) en YYYY-MM-DD:');
						expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
						expect(putFlow).toHaveBeenCalledWith(
							testEnv.FLOW_KV,
							'111111111',
							expect.objectContaining({ reporteStage: 'inicio', promptMessageId: 702 }),
						);
					});

					it('a viewer tapping either button gets an insufficient-role alert', async () => {
						await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['rh'])), undefined, envWithRoles('333333333:viewer'));
						expect(bodyOf(0)).toMatchObject({ show_alert: true });
					});
				});

				it('an invalid inicio date is rejected, no confirm step', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', reporteColor: '' }));

					await runWebhook(telegramReply(111111111, 1, 'not-a-date', 701));

					expect(sentTexts()[0]).toContain('inválida');
					expect(putFlow).not.toHaveBeenCalled();
				});

				it('a valid inicio reply shows a Confirmar/Cancelar summary and does not write yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', reporteColor: '' }));

					await runWebhook(telegramReply(111111111, 1, '2026-09-05', 701));

					expect(recordInicio).not.toHaveBeenCalled();
					const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
					expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
				});

				it('Confirmar on inicio calls recordInicio, logs audit, clears the flow', async () => {
					vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'inicio', value: '2026-09-05', reporteColor: '' }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(recordInicio).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 5, { fecha: '2026-09-05' });
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'editar', domain: 'reportes' }),
					);
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				});

				describe('cierre: fecha decision, then observaciones', () => {
					it('tapping "Usar hoy" advances straight to the observaciones force_reply, fecha fixed to today', async () => {
						vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'cierre', reporteColor: '' }));
						fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 702 } }));
						fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 703 } }));

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rh'])));

						expect(recordCierre).not.toHaveBeenCalled();
						expect(bodyOf(0).reply_markup.inline_keyboard[0][0].text).toBe('Sin observaciones');
						expect(bodyOf(1).text).toContain('observaciones');
						expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
						expect(putFlow).toHaveBeenCalledWith(
							testEnv.FLOW_KV,
							'111111111',
							expect.objectContaining({
								reporteStage: 'cierre-observaciones',
								reporteFechaCierre: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
								promptMessageId: 703,
							}),
						);
					});

					it('tapping "Escribir otra fecha" sends the date-only force_reply (no combined observaciones wording)', async () => {
						vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'cierre', reporteColor: '' }));
						fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 704 } }));

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rf'])));

						expect(bodyOf(0).text).toBe('Escribe la fecha de cierre en formato YYYY-MM-DD:');
						expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
					});

					it('an invalid typed cierre date is rejected, still at stage cierre', async () => {
						vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'cierre', reporteColor: '' }));

						await runWebhook(telegramReply(111111111, 1, 'not-a-date', 701));

						expect(sentTexts()[0]).toContain('inválida');
						expect(putFlow).not.toHaveBeenCalled();
					});

					it('a valid typed cierre date advances to the observaciones force_reply, fecha stored', async () => {
						vi.mocked(getFlow).mockResolvedValue(pendingReporteFlow({ reporteStage: 'cierre', reporteColor: '' }));
						fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 704 } }));
						fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 705 } }));

						await runWebhook(telegramReply(111111111, 1, '2026-09-06', 701));

						expect(recordCierre).not.toHaveBeenCalled();
						expect(bodyOf(0).reply_markup.inline_keyboard[0]).toEqual([
							{ text: 'Sin observaciones', callback_data: encodeCb(['so']) },
						]);
						expect(bodyOf(1).text).toContain('observaciones');
						expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
						expect(putFlow).toHaveBeenCalledWith(
							testEnv.FLOW_KV,
							'111111111',
							expect.objectContaining({ reporteStage: 'cierre-observaciones', reporteFechaCierre: '2026-09-06', promptMessageId: 705 }),
						);
					});

					it('replying "-" to the observaciones prompt shows Confirmar/Cancelar with no observaciones in the summary', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({ reporteStage: 'cierre-observaciones', reporteFechaCierre: '2026-09-06', reporteColor: '' }),
						);

						await runWebhook(telegramReply(111111111, 1, '-', 701));

						expect(recordCierre).not.toHaveBeenCalled();
						expect(bodyOf(0).text).toContain('2026-09-06');
						expect(bodyOf(0).text).not.toContain('Observaciones');
						const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
						expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
					});

					it('tapping Sin observaciones shows Confirmar/Cancelar with no observaciones, value stored empty', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({ reporteStage: 'cierre-observaciones', reporteFechaCierre: '2026-09-06', reporteColor: '' }),
						);

						await runWebhook(telegramCallback(111111111, 1, 704, encodeCb(['so'])));

						expect(recordCierre).not.toHaveBeenCalled();
						expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '' }));
						const summary = sentTexts().find((t) => t.includes('¿Registrar cierre'));
						expect(summary).toContain('2026-09-06');
						expect(summary).not.toContain('Observaciones');
					});

					it('tapping Sin observaciones without a cierre-observaciones flow is rejected, nothing stored', async () => {
						vi.mocked(getFlow).mockResolvedValue(null);

						await runWebhook(telegramCallback(111111111, 1, 704, encodeCb(['so'])));

						expect(putFlow).not.toHaveBeenCalled();
						expect(sentTexts().some((t) => t.includes('¿Registrar cierre'))).toBe(false);
					});

					it('plain text (not a reply) while the observaciones prompt is open is taken as the answer', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({ reporteStage: 'cierre-observaciones', reporteFechaCierre: '2026-09-06', reporteColor: '' }),
						);

						await runWebhook(telegramUpdate(111111111, 1, 'Se cambió el fusor'));

						expect(bodyOf(0).text).toContain('Se cambió el fusor');
						expect(bodyOf(0).text).toContain('¿Registrar cierre');
					});

					it('a slash command while a flow is open still runs the command, not the flow', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({ reporteStage: 'cierre-observaciones', reporteFechaCierre: '2026-09-06', reporteColor: '' }),
						);

						await runWebhook(telegramUpdate(111111111, 1, '/menu'));

						expect(putFlow).not.toHaveBeenCalled();
						expect(sentTexts().some((t) => t.includes('¿Registrar cierre'))).toBe(false);
					});

					it('replying with real text shows those observaciones in the Confirmar/Cancelar summary', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({ reporteStage: 'cierre-observaciones', reporteFechaCierre: '2026-09-06', reporteColor: '' }),
						);

						await runWebhook(telegramReply(111111111, 1, 'Se reemplazó el rodillo', 701));

						expect(bodyOf(0).text).toContain('Se reemplazó el rodillo');
					});

					it('Confirmar after "-" calls recordCierre without observaciones, clears the flow', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({
								reporteStage: 'cierre-observaciones',
								reporteFechaCierre: '2026-09-06',
								value: '',
								reporteColor: '',
							}),
						);

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

						expect(recordCierre).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 5, {
							fecha: '2026-09-06',
							observaciones: undefined,
						});
						expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					});

					it('Confirmar with observaciones calls recordCierre with them', async () => {
						vi.mocked(getFlow).mockResolvedValue(
							pendingReporteFlow({
								reporteStage: 'cierre-observaciones',
								reporteFechaCierre: '2026-09-06',
								value: 'Se reemplazó el rodillo',
								reporteColor: '',
							}),
						);

						await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

						expect(recordCierre).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, 5, {
							fecha: '2026-09-06',
							observaciones: 'Se reemplazó el rodillo',
						});
					});
				});
			});

			describe('mixed-TIPO "Actualizar reporte" resolution', () => {
				it('a mixed-TIPO ambiguous pick-list (one tinta + one correctivo) still disambiguates correctly', async () => {
					vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [['172.16.1.028', '', '', '', '', '', '', '']] });
					vi.mocked(findOpenReportsByIp).mockResolvedValue([
						{ rowNumber: 5, row: ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''] },
						{
							rowNumber: 9,
							row: ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF presenta fallas', 'pendiente', '', '', '', ''],
						},
					]);

					await runWebhook(telegramReply(111111111, 1, '172.16.1.028', 501, REPORTES_ACTUALIZAR_PROMPT));

					const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
					// 2 report entries + the trailing Menú row button.
					expect(buttons).toHaveLength(3);
					expect(putFlow).not.toHaveBeenCalled();
					// The correctivo entry's button falls back to DESCRIPCION since
					// COLOR is blank -- no bare " — pendiente" with a dangling dash.
					expect(buttons.map((b: { text: string }) => b.text)).toContain('ADF presenta fallas — pendiente');
				});

				it('tapping the correctivo entry from a mixed-TIPO pick list continues to the inicio decision screen', async () => {
					vi.mocked(findOpenReportsByIp).mockResolvedValue([
						{
							rowNumber: 9,
							row: ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF presenta fallas', 'pendiente', '', '', '', ''],
						},
					]);

					await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['rr', '172.16.1.028', '9'])));

					expect(bodyOf(0).text).toContain('Fecha de inicio');
				});
			});
		});

		describe('Crear reporte', () => {
			const REPORTES_CREAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';
			const REPORTE_CORRECTIVO_DETALLE_PROMPT = 'Escribe brevemente qué se va a revisar/reparar:';
			const REPORTE_NUMERO_PROMPT = 'Escribe el # de reporte (opcional):';
			const REPORTE_NUMERO_OMITIR_TEXT = '¿Aún no tienes el # de reporte? Puedes omitirlo y agregarlo después:';

			// Optional # de reporte step: an Omitir button message first, then the
			// force_reply prompt last (so the reply box stays open on the prompt).
			function expectOptionalNumeroPrompt() {
				expect(bodyOf(0).text).toBe(REPORTE_NUMERO_OMITIR_TEXT);
				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([[{ text: 'Omitir', callback_data: encodeCb(['rco']) }]]);
				expect(bodyOf(1).text).toBe(REPORTE_NUMERO_PROMPT);
				expect(bodyOf(1).reply_markup).toEqual({ force_reply: true });
			}

			function printerRow(overrides: { ip?: string } = {}) {
				return DOMAINS.impresora.fields.map((f) => (f.id === 'ip' ? (overrides.ip ?? '172.16.1.099') : ''));
			}

			it('/nr and the "Crear reporte" button both send the same IP force_reply prompt and store a reporteCrear flow', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 801 } }));

				await runWebhook(telegramUpdate(111111111, 1, '/nr'));

				expect(bodyOf(0).text).toBe(REPORTES_CREAR_IP_PROMPT);
				expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
				expect(putFlow).toHaveBeenCalledWith(
					testEnv.FLOW_KV,
					'111111111',
					expect.objectContaining({ kind: 'reporteCrear', reporteCrearStage: 'ip', promptMessageId: 801 }),
				);
			});

			it('a viewer typing /nr gets the insufficient-role message and no flow is stored', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/nr'), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('an unknown printer identifier at the ip step errors, clears the flow, asks nothing further', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteCrearFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramReply(111111111, 1, '10.0.0.99', 801));

				expect(sentTexts()[0]).toContain('10.0.0.99');
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('an ambiguous identifier offers the matching printers as buttons (no motivo buttons yet), keeping the flow', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteCrearFlow());
				vi.mocked(fetchRows).mockResolvedValue({
					header: [],
					rows: [printerRow({ ip: '172.16.1.099' }), printerRow({ ip: '172.16.2.099' })],
				});

				await runWebhook(telegramReply(111111111, 1, '099', 801));

				const callbacks = bodyOf(0).reply_markup.inline_keyboard.flat().map((b: { callback_data: string }) => b.callback_data);
				expect(callbacks).toEqual([encodeCb(['ap', 'rn', '172.16.1.099']), encodeCb(['ap', 'rn', '172.16.2.099']), encodeCb(['m'])]);
				expect(clearFlow).not.toHaveBeenCalled();
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('replying "cancelar" at the ip step clears the flow without writing', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteCrearFlow());

				await runWebhook(telegramReply(111111111, 1, 'cancelar', 801));

				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				expect(createLimpiezaReport).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual(['Creación cancelada.']);
			});

			it('a found printer shows "Limpieza G. y Mantenimiento"/"Correctivo" buttons and clears the flow (no more force_reply pending)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteCrearFlow());
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [printerRow({ ip: '172.16.1.099' })] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 801));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual([
					'Tinta / Tóner',
					'Limpieza G. y Mantenimiento',
					'Correctivo',
					'❌ Cancelar',
					'◀ Menú',
				]);
				expect(buttons[0].callback_data).toBe(encodeCb(['rct', '172.16.1.099', 'b']));
				expect(buttons[1].callback_data).toBe(encodeCb(['rcl', '172.16.1.099']));
				expect(buttons[2].callback_data).toBe(encodeCb(['rcc', '172.16.1.099']));
				expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
			});

			it('a COLOR printer\'s Tinta / Tóner button carries the COLOR flag', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingReporteCrearFlow());
				const colorRow = DOMAINS.impresora.fields.map((f) => (f.id === 'ip' ? '172.16.1.099' : f.id === 'tipo' ? 'COLOR' : ''));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [colorRow] });

				await runWebhook(telegramReply(111111111, 1, '172.16.1.099', 801));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.flat();
				expect(buttons[0].callback_data).toBe(encodeCb(['rct', '172.16.1.099', 'c']));
			});

			describe('Limpieza G. y Mantenimiento (straight to numero)', () => {
				it('tapping it sends the optional # de reporte prompt (with Omitir) and stores a reporteCrear flow carrying the ip+motivo', async () => {
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 801 } }));
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 802 } }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rcl', '172.16.1.099'])));

					expectOptionalNumeroPrompt();
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({
							kind: 'reporteCrear',
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'limpieza',
							key: '172.16.1.099',
							promptMessageId: 802,
						}),
					);
				});

				it('a viewer tapping it gets an insufficient-role alert and no flow is stored', async () => {
					await runWebhook(
						telegramCallback(333333333, 1, 60, encodeCb(['rcl', '172.16.1.099'])),
						undefined,
						envWithRoles('333333333:viewer'),
					);

					expect(putFlow).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});

				it('a valid # de reporte reply shows a Confirmar/Cancelar summary and does not write yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, 'R-001', 801));

					expect(createLimpiezaReport).not.toHaveBeenCalled();
					const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
					expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
					expect(bodyOf(0).text).toContain('R-001');
				});

				it('an empty # de reporte reply is rejected, no flow change', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, '   ', 801));

					expect(sentTexts()).toEqual(['Escribe el # de reporte.']);
					expect(putFlow).not.toHaveBeenCalled();
					expect(createLimpiezaReport).not.toHaveBeenCalled();
				});

				it('a typed # de reporte keeps the exact summary text', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, 'R-001', 801));

					expect(sentTexts()).toEqual(['¿Crear reporte de limpieza para 172.16.1.099?\n# de reporte: R-001']);
					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: 'R-001' }));
				});

				it('tapping Omitir shows the Confirmar/Cancelar summary with "(sin número)", stores a blank number, no write yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099' }),
					);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rco'])));

					expect(sentTexts()[0]).toBe('¿Crear reporte de limpieza para 172.16.1.099?\n# de reporte: (sin número)');
					expect(bodyOf(0).reply_markup.inline_keyboard[0]).toEqual([
						{ text: 'Confirmar', callback_data: encodeCb(['y']) },
						{ text: 'Cancelar', callback_data: encodeCb(['x']) },
					]);
					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '' }));
					expect(createLimpiezaReport).not.toHaveBeenCalled();
				});

				it('Confirmar after Omitir creates the limpieza report with a blank # de reporte', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099', value: '' }),
					);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Ana' }));

					expect(createLimpiezaReport).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, { ip: '172.16.1.099', numeroReporte: '' });
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'crear', domain: 'reportes', detail: 'Reporte de limpieza creado (sin # de reporte)' }),
					);
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toBe('Creé un reporte de limpieza para 172.16.1.099. Quedó pendiente.\n# de reporte: (sin número)');
				});

				it('tapping Omitir with no flow is rejected as expired, nothing stored or created', async () => {
					vi.mocked(getFlow).mockResolvedValue(null);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rco'])));

					expect(bodyOf(0)).toMatchObject({ text: 'La edición expiró, vuelve a empezar.', show_alert: true });
					expect(putFlow).not.toHaveBeenCalled();
					expect(createLimpiezaReport).not.toHaveBeenCalled();
					expect(createTintaReport).not.toHaveBeenCalled();
				});

				it.each([
					['a reporte (Actualizar) flow', () => pendingReporteFlow({ reporteStage: 'inicio' })],
					['a reporteCrear flow still at the detalle step', () => pendingReporteCrearFlow({ reporteCrearStage: 'detalle', reporteCrearMotivo: 'correctivo', key: '172.16.1.099' })],
					['a reporteCrear flow whose number was already decided', () => pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099', value: 'R-001' })],
				])('tapping Omitir with %s is rejected as expired, nothing stored or created', async (_label, flow) => {
					vi.mocked(getFlow).mockResolvedValue(flow());

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rco'])));

					expect(bodyOf(0)).toMatchObject({ text: 'La edición expiró, vuelve a empezar.', show_alert: true });
					expect(putFlow).not.toHaveBeenCalled();
					expect(createLimpiezaReport).not.toHaveBeenCalled();
					expect(createCorrectivoReport).not.toHaveBeenCalled();
					expect(createTintaReport).not.toHaveBeenCalled();
				});

				it('a viewer tapping Omitir gets an insufficient-role alert, nothing stored', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099' }),
					);

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['rco'])), undefined, envWithRoles('333333333:viewer'));

					expect(bodyOf(0)).toMatchObject({ text: 'No tienes permiso para esa acción.', show_alert: true });
					expect(putFlow).not.toHaveBeenCalled();
				});

				it('replying "cancelar" at the numero step clears the flow without writing', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'numero', reporteCrearMotivo: 'limpieza', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, 'cancelar', 801));

					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(createLimpiezaReport).not.toHaveBeenCalled();
					expect(sentTexts()).toEqual(['Creación cancelada.']);
				});

				it('Confirmar calls createLimpiezaReport with the ip+numeroReporte, logs audit, clears the flow', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'limpieza',
							key: '172.16.1.099',
							value: 'R-001',
						}),
					);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Ana' }));

					expect(createLimpiezaReport).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						ip: '172.16.1.099',
						numeroReporte: 'R-001',
					});
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'crear', domain: 'reportes', key: '172.16.1.099' }),
					);
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toContain('R-001');
				});

				it('a viewer cannot confirm (role re-checked at confirm time, defense in depth)', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'limpieza',
							key: '172.16.1.099',
							value: 'R-001',
						}),
					);

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

					expect(createLimpiezaReport).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});
			});

			describe('Tinta / Tóner (color pick -> tinta report)', () => {
				function colorButtons() {
					return bodyOf(0)
						.reply_markup.inline_keyboard.flat()
						.map((b: { text: string; callback_data: string }) => b);
				}

				it('a B/N printer only offers Negro, plus Cancelar and Menú', async () => {
					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rct', '172.16.1.099', 'b'])));

					const buttons = colorButtons();
					expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Negro', '❌ Cancelar', '◀ Menú']);
					expect(buttons[0].callback_data).toBe(encodeCb(['rck', 'negro', '172.16.1.099']));
					expect(createTintaReport).not.toHaveBeenCalled();
				});

				it('a COLOR printer offers all 4 cartridge colors', async () => {
					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rct', '172.16.1.099', 'c'])));

					expect(colorButtons().map((b: { text: string }) => b.text)).toEqual([
						'Negro',
						'Azul',
						'Rosa',
						'Amarillo',
						'❌ Cancelar',
						'◀ Menú',
					]);
				});

				function mockPrinterModelo() {
					vi.mocked(findRowByKey).mockResolvedValue({
						rowNumber: 2,
						row: DOMAINS.impresora.fields.map((f) => (f.id === 'modelo' ? 'HP-2055' : f.id === 'ip' ? '172.16.1.099' : '')),
					});
				}

				function tintaNumeroFlow(overrides: Partial<FlowState> = {}) {
					return pendingReporteCrearFlow({
						reporteCrearStage: 'numero',
						reporteCrearMotivo: 'tinta',
						reporteCrearColor: 'azul',
						key: '172.16.1.099',
						...overrides,
					});
				}

				it('tapping a color asks the optional # de reporte (with Omitir) and stores the flow, creating nothing yet', async () => {
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 811 } }));
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 812 } }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rck', 'azul', '172.16.1.099'])));

					expectOptionalNumeroPrompt();
					expect(createTintaReport).not.toHaveBeenCalled();
					expect(logAction).not.toHaveBeenCalled();
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({
							kind: 'reporteCrear',
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'tinta',
							reporteCrearColor: 'azul',
							key: '172.16.1.099',
							promptMessageId: 812,
						}),
					);
				});

				it('a typed # de reporte creates the tinta report with that number right away (no confirm), audits it, clears the flow', async () => {
					mockPrinterModelo();
					vi.mocked(getFlow).mockResolvedValue(tintaNumeroFlow());

					await runWebhook(telegramReply(111111111, 1, ' PROV-7 ', 801));

					expect(createTintaReport).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						ip: '172.16.1.099',
						modelo: 'HP-2055',
						color: 'azul',
						descripcion: 'Tóner azul, reporte creado manualmente',
						numeroReporte: 'PROV-7',
					});
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'crear', domain: 'reportes', key: '172.16.1.099', detail: 'Reporte de tinta creado (azul, # PROV-7)' }),
					);
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()).toEqual([
						'Creé un reporte de tinta para 172.16.1.099 (azul). Quedó pendiente de pedido.\n# de reporte: PROV-7\nUsa "Actualizar reporte" para registrar el levantamiento y la entrega.',
					]);
				});

				it('an empty typed # de reporte is rejected, nothing created', async () => {
					vi.mocked(getFlow).mockResolvedValue(tintaNumeroFlow());

					await runWebhook(telegramReply(111111111, 1, '   ', 801));

					expect(sentTexts()).toEqual(['Escribe el # de reporte.']);
					expect(createTintaReport).not.toHaveBeenCalled();
					expect(putFlow).not.toHaveBeenCalled();
				});

				it('tapping Omitir creates the tinta report without a number, with the original confirmation', async () => {
					mockPrinterModelo();
					vi.mocked(getFlow).mockResolvedValue(tintaNumeroFlow());

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rco'])));

					expect(createTintaReport).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						ip: '172.16.1.099',
						modelo: 'HP-2055',
						color: 'azul',
						descripcion: 'Tóner azul, reporte creado manualmente',
					});
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'crear', domain: 'reportes', key: '172.16.1.099', detail: 'Reporte de tinta creado (azul)' }),
					);
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(sentTexts()[0]).toBe(
						'Creé un reporte de tinta para 172.16.1.099 (azul). Quedó pendiente de pedido.\nUsa "Actualizar reporte" para registrar el # de reporte del proveedor y la entrega.',
					);
				});

				it('a viewer tapping Omitir on the tinta step creates nothing', async () => {
					vi.mocked(getFlow).mockResolvedValue(tintaNumeroFlow());

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['rco'])), undefined, envWithRoles('333333333:viewer'));

					expect(createTintaReport).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});

				it('a viewer typing the tinta # de reporte creates nothing', async () => {
					vi.mocked(getFlow).mockResolvedValue(tintaNumeroFlow());

					await runWebhook(telegramReply(333333333, 1, 'PROV-7', 801), undefined, envWithRoles('333333333:viewer'));

					expect(createTintaReport).not.toHaveBeenCalled();
					expect(sentTexts()).toEqual(['No tienes permiso para esa acción.']);
				});

				it('a viewer tapping Tinta / Tóner or a color gets an insufficient-role alert and nothing is created', async () => {
					const viewerEnv = envWithRoles('333333333:viewer');
					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['rct', '172.16.1.099', 'b'])), undefined, viewerEnv);
					expect(bodyOf(0)).toMatchObject({ show_alert: true });

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['rck', 'negro', '172.16.1.099'])), undefined, viewerEnv);
					expect(createTintaReport).not.toHaveBeenCalled();
					expect(bodyOf(1)).toMatchObject({ show_alert: true });
				});
			});

			describe('Correctivo (detalle -> numero -> Confirmar/Cancelar)', () => {
				it('tapping it sends the detalle force_reply prompt and stores a reporteCrear flow carrying the ip+motivo', async () => {
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 802 } }));

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rcc', '172.16.1.099'])));

					expect(bodyOf(0).text).toBe(REPORTE_CORRECTIVO_DETALLE_PROMPT);
					expect(bodyOf(0).reply_markup).toEqual({ force_reply: true });
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({
							kind: 'reporteCrear',
							reporteCrearStage: 'detalle',
							reporteCrearMotivo: 'correctivo',
							key: '172.16.1.099',
							promptMessageId: 802,
						}),
					);
				});

				it('a viewer tapping it gets an insufficient-role alert and no flow is stored', async () => {
					await runWebhook(
						telegramCallback(333333333, 1, 60, encodeCb(['rcc', '172.16.1.099'])),
						undefined,
						envWithRoles('333333333:viewer'),
					);

					expect(putFlow).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});

				it('a valid detalle reply advances to the optional # de reporte prompt (with Omitir), no write yet', async () => {
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 802 } }));
					fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 803 } }));
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'detalle', reporteCrearMotivo: 'correctivo', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, 'ADF presenta fallas', 801));

					expect(createCorrectivoReport).not.toHaveBeenCalled();
					expectOptionalNumeroPrompt();
					expect(putFlow).toHaveBeenCalledWith(
						testEnv.FLOW_KV,
						'111111111',
						expect.objectContaining({
							kind: 'reporteCrear',
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'correctivo',
							reporteCrearDetalle: 'ADF presenta fallas',
							key: '172.16.1.099',
							promptMessageId: 803,
						}),
					);
				});

				it('an empty detalle reply is rejected, no flow change', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'detalle', reporteCrearMotivo: 'correctivo', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, '   ', 801));

					expect(putFlow).not.toHaveBeenCalled();
				});

				it('replying "cancelar" at the detalle step clears the flow without writing', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({ reporteCrearStage: 'detalle', reporteCrearMotivo: 'correctivo', key: '172.16.1.099' }),
					);

					await runWebhook(telegramReply(111111111, 1, 'cancelar', 801));

					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(createCorrectivoReport).not.toHaveBeenCalled();
					expect(sentTexts()).toEqual(['Creación cancelada.']);
				});

				it('a valid # de reporte reply (after detalle) shows a Confirmar/Cancelar summary with both detalle and número, does not write yet', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'correctivo',
							reporteCrearDetalle: 'ADF presenta fallas',
							key: '172.16.1.099',
						}),
					);

					await runWebhook(telegramReply(111111111, 1, 'R-002', 801));

					expect(createCorrectivoReport).not.toHaveBeenCalled();
					const buttons = bodyOf(0).reply_markup.inline_keyboard[0];
					expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Confirmar', 'Cancelar']);
					expect(bodyOf(0).text).toContain('ADF presenta fallas');
					expect(bodyOf(0).text).toContain('R-002');
				});

				it('tapping Omitir shows the summary with detalle and "(sin número)"; Confirmar then creates it with a blank number', async () => {
					const flow = pendingReporteCrearFlow({
						reporteCrearStage: 'numero',
						reporteCrearMotivo: 'correctivo',
						reporteCrearDetalle: 'ADF presenta fallas',
						key: '172.16.1.099',
					});
					vi.mocked(getFlow).mockResolvedValue(flow);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['rco'])));

					expect(sentTexts()[0]).toBe('¿Crear reporte correctivo para 172.16.1.099?\nDetalle: ADF presenta fallas\n# de reporte: (sin número)');
					expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ value: '' }));
					expect(createCorrectivoReport).not.toHaveBeenCalled();

					vi.mocked(getFlow).mockResolvedValue({ ...flow, value: '' });
					fetchSpy.mockClear();
					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(createCorrectivoReport).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						ip: '172.16.1.099',
						detalle: 'ADF presenta fallas',
						numeroReporte: '',
					});
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ detail: 'Reporte correctivo creado: ADF presenta fallas (sin # de reporte)' }),
					);
					expect(sentTexts()[0]).toBe(
						'Creé un reporte correctivo para 172.16.1.099. Quedó pendiente.\nDetalle: ADF presenta fallas\n# de reporte: (sin número)',
					);
				});

				it('replying "cancelar" at the numero step clears the flow without writing', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'correctivo',
							reporteCrearDetalle: 'ADF presenta fallas',
							key: '172.16.1.099',
						}),
					);

					await runWebhook(telegramReply(111111111, 1, 'cancelar', 801));

					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(createCorrectivoReport).not.toHaveBeenCalled();
					expect(sentTexts()).toEqual(['Creación cancelada.']);
				});

				it('tapping the "Cancelar" button on the Confirmar/Cancelar summary clears the flow without writing', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'correctivo',
							reporteCrearDetalle: 'ADF presenta fallas',
							key: '172.16.1.099',
							value: 'R-002',
						}),
					);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['x'])));

					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
					expect(createCorrectivoReport).not.toHaveBeenCalled();
					expect(sentTexts()[0]).toBe('Creación cancelada.');
				});

				it('Confirmar calls createCorrectivoReport with the ip+detalle+numeroReporte, logs audit, clears the flow', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'correctivo',
							reporteCrearDetalle: 'ADF presenta fallas',
							key: '172.16.1.099',
							value: 'R-002',
						}),
					);

					await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

					expect(createCorrectivoReport).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
						ip: '172.16.1.099',
						detalle: 'ADF presenta fallas',
						numeroReporte: 'R-002',
					});
					expect(logAction).toHaveBeenCalledWith(
						'fake-access-token',
						testEnv.SHEET_ID,
						expect.objectContaining({ action: 'crear', domain: 'reportes', key: '172.16.1.099' }),
					);
					expect(clearFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111');
				});

				it('a viewer cannot confirm (role re-checked at confirm time, defense in depth)', async () => {
					vi.mocked(getFlow).mockResolvedValue(
						pendingReporteCrearFlow({
							reporteCrearStage: 'numero',
							reporteCrearMotivo: 'correctivo',
							reporteCrearDetalle: 'ADF presenta fallas',
							key: '172.16.1.099',
							value: 'R-002',
						}),
					);

					await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

					expect(createCorrectivoReport).not.toHaveBeenCalled();
					expect(bodyOf(0)).toMatchObject({ show_alert: true });
				});
			});
		});
	});

	describe('/menu', () => {
		it('replies with a 2-column domain-selector keyboard (including IP Libre, Lecturas de Tóner, Reportes and Stock de Consumibles) and fetches no Google access token', async () => {
			await runWebhook(telegramUpdate(111111111, 1, '/menu'));

			expect(calledMethods()).toEqual(['sendMessage']);
			const rows = bodyOf(0).reply_markup.inline_keyboard;
			expect(rows).toEqual([
				[
					{ text: '🖥️ Equipo', callback_data: encodeCb(['d', 'e']), style: 'primary' },
					{ text: '🗄️ Servidor', callback_data: encodeCb(['d', 's']), style: 'primary' },
				],
				[
					{ text: '🖨️ Impresora', callback_data: encodeCb(['d', 'i']), style: 'primary' },
					{ text: '🌐 IP Libre', callback_data: encodeCb(['d', 'f']), style: 'primary' },
				],
				[
					{ text: '💧 Lecturas de Tóner', callback_data: encodeCb(['d', 't']), style: 'primary' },
					{ text: '📋 Reportes', callback_data: encodeCb(['d', 'r']), style: 'primary' },
				],
				[{ text: '📦 Stock de Consumibles', callback_data: encodeCb(['d', 'k']), style: 'primary' }],
			]);
			expect(bodyOf(0).text).toBe('🏠 <b>Menú Principal</b>');
			expect(bodyOf(0).parse_mode).toBe('HTML');
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('a domain button opens a 2-column, 3-action selector (Consultar/Editar/Listar), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['d', 's'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.message_id).toBe(77);
			expect(body.reply_markup.inline_keyboard).toEqual([
				[
					{ text: 'Consultar', callback_data: encodeCb(['a', '/cs']) },
					{ text: 'Editar', callback_data: encodeCb(['a', '/es']) },
				],
				[{ text: 'Listar', callback_data: encodeCb(['a', '/ls']) }],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('the ip-libre domain button opens a 2-action selector (Listar/Crear only, no Consultar/Editar), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['d', 'f'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.message_id).toBe(77);
			expect(body.reply_markup.inline_keyboard).toEqual([
				[
					{ text: 'Listar', callback_data: encodeCb(['a', '/lf']) },
					{ text: 'Crear', callback_data: encodeCb(['a', '/nf']) },
				],
				[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
			]);
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('tapping "Consultar" in the action selector sends a force_reply prompt (new message, not an edit), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/cs'])));

			expect(calledMethods()).toEqual(['sendMessage', 'answerCallbackQuery']);
			const body = bodyOf(0);
			expect(body.text).toBe('Escribe la IP o el último octeto:');
			expect(body.reply_markup).toEqual({ force_reply: true });
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it.each<[DomainId]>([['equipo'], ['servidor'], ['impresora']])(
			'replying to the %s consultar prompt looks it up under that domain, no /ce needed',
			async (domainId) => {
				const domain = DOMAINS[domainId];
				const row = domain.fields.map((_, index) => (index === 0 ? 'KEY1' : `value-${index}`));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramReply(111111111, 1, 'KEY1', 501, consultarPromptTextFor(domain)));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }));
				expect(bodyOf(0).text).toContain(`${domain.fields[0].label}: KEY1`);
			},
		);

		it('replying "cancelar" to the consultar prompt cancels without attempting a lookup', async () => {
			await runWebhook(telegramReply(111111111, 1, 'cancelar', 501, consultarPromptTextFor(DOMAINS.servidor)));

			expect(findRowByKey).not.toHaveBeenCalled();
			expect(sentTexts()).toEqual(['Consulta cancelada.']);
		});

		it('the back button returns to the domain selector, via editMessageText', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['m'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).reply_markup.inline_keyboard[0][0]).toEqual({
				text: '🖥️ Equipo',
				callback_data: encodeCb(['d', 'e']),
				style: 'primary',
			});
			expect(bodyOf(0).text).toBe('🏠 <b>Menú Principal</b>');
			expect(bodyOf(0).parse_mode).toBe('HTML');
		});

		it('tapping "Listar" in the action selector executes the listing directly', async () => {
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/le'])));

			expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: 'equipo' }));
			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
		});

		it('tapping "Editar" in the action selector still shows the usage syntax (editar needs a key typed in), fetching no token', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/ee'])));

			expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
			expect(bodyOf(0).text).toBe('Uso: /ee <clave>.');
			expect(getGoogleAccessToken).not.toHaveBeenCalled();
		});

		it('an unrecognized action-selector alias answers with an alert and no message edit', async () => {
			await runWebhook(telegramCallback(111111111, 1, 77, encodeCb(['a', '/zz'])));

			expect(calledMethods()).toEqual(['answerCallbackQuery']);
			expect(bodyOf(0).text).toBe('Acción no reconocida.');
			expect(bodyOf(0).show_alert).toBe(true);
		});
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
			const row = DOMAINS.equipo.fields.map((_, i) => (i === keyIndexOf(DOMAINS.equipo) ? 'KEY1' : `value-${i}`));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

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
				const row = domain.fields.map((_, index) => (index === keyIndexOf(domain) ? 'KEY1' : `value-${index}`));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', letter, 'KEY1'])));

				expect(fetchRows).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, expect.objectContaining({ id: domainId }));
				expect(sentTexts()[0]).toContain(`${domain.fields[1].label}: value-1`);
			});

			it('replies not-found when the row is missing', async () => {
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', letter, 'NOPE'])));

				expect(sentTexts()[0]).toContain('NOPE');
			});
		});
	});

	describe('role-based permissions', () => {
		const INSUFFICIENT_ROLE = 'No tienes permiso para esa acción.';

		it('a user listed with an unrecognized role string gets the same NOT_ALLOWED message as an unlisted user', async () => {
			await runWebhook(telegramUpdate(444444444, 1, '/menu'), undefined, envWithRoles('444444444:bogus'));

			expect(sentTexts()).toEqual(['No tienes permiso para usar este bot.']);
		});

		describe('editar requires editor+', () => {
			it('a viewer typing /ee gets the insufficient-role message and no lookup is attempted', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/ee EQ-01'), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual([INSUFFICIENT_ROLE]);
				expect(getGoogleAccessToken).not.toHaveBeenCalled();
			});

			it('a viewer tapping a field-pick button (kind f) gets an insufficient-role alert and no flow is stored', async () => {
				await runWebhook(
					telegramCallback(333333333, 1, 50, encodeCb(['f', 'e', 'EQ-01', 'usuario'])),
					undefined,
					envWithRoles('333333333:viewer'),
				);

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a viewer tapping the Editar shortcut on a consultar card (kind v) gets an insufficient-role alert', async () => {
				await runWebhook(telegramCallback(333333333, 1, 90, encodeCb(['v', 'e', 'EQ-01'])), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
			});

			it('a viewer tapping "Editar" in the action selector (kind a resolving to editar) gets an insufficient-role alert', async () => {
				await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['a', '/ee'])), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
			});

			it('an editor typing /ee still successfully opens the field-pick keyboard (regression)', async () => {
				const row = DOMAINS.equipo.fields.map((_, i) => (i === keyIndexOf(DOMAINS.equipo) ? 'EQ-01' : `value-${i}`));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramUpdate(222222222, 1, '/ee EQ-01'), undefined, envWithRoles('222222222:editor'));

				expect(updateCells).not.toHaveBeenCalled();
				expect(bodyOf(0).reply_markup.inline_keyboard.at(-1)).toEqual([{ text: '❌ Cancelar', callback_data: encodeCb(['x']) }]);
			});
		});

		describe('crear requires editor+', () => {
			it('a viewer typing /nf gets the insufficient-role message and no flow is stored', async () => {
				await runWebhook(telegramUpdate(333333333, 1, '/nf'), undefined, envWithRoles('333333333:viewer'));

				expect(sentTexts()).toEqual([INSUFFICIENT_ROLE]);
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('a viewer tapping "Crear" in the action selector (kind a resolving to crear) gets an insufficient-role alert', async () => {
				await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['a', '/nf'])), undefined, envWithRoles('333333333:viewer'));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('defense in depth: a viewer whose pending flow is somehow create-kind is still refused at the force-reply capture step', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow());

				await runWebhook(telegramReply(333333333, 1, '10.0.0.12', 501), undefined, envWithRoles('333333333:viewer'));

				expect(fetchRows).not.toHaveBeenCalled();
				expect(insertRow).not.toHaveBeenCalled();
				expect(sentTexts()).toEqual([INSUFFICIENT_ROLE]);
			});

			it('an editor typing /nf still successfully triggers the crear prompt (regression)', async () => {
				fetchSpy.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 501 } }));

				await runWebhook(telegramUpdate(222222222, 1, '/nf'), undefined, envWithRoles('222222222:editor'));

				expect(bodyOf(0).text).toBe('Escribe la nueva IP libre:');
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '222222222', expect.objectContaining({ kind: 'create' }));
			});
		});

		describe('borrar requires admin+', () => {
			it('an editor tapping Borrar (kind b) gets an insufficient-role alert and no flow is stored', async () => {
				await runWebhook(telegramCallback(222222222, 1, 50, encodeCb(['b', 'f', '10.0.0.5'])), undefined, envWithRoles('222222222:editor'));

				expect(calledMethods()).toEqual(['answerCallbackQuery']);
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
				expect(putFlow).not.toHaveBeenCalled();
			});

			it('an admin tapping Borrar still successfully opens the confirm prompt (regression)', async () => {
				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['b', 'f', '10.0.0.5'])), undefined, envWithRoles('111111111:admin'));

				expect(calledMethods()).toEqual(['editMessageText', 'answerCallbackQuery']);
				expect(putFlow).toHaveBeenCalledWith(testEnv.FLOW_KV, '111111111', expect.objectContaining({ kind: 'delete' }));
			});
		});

		describe('confirm step (kind y) re-derives the required role from FlowState.kind, defense in depth', () => {
			it('an editor confirming a delete-kind flow is refused; deleteRow is never called', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow());

				await runWebhook(telegramCallback(222222222, 1, 60, encodeCb(['y'])), undefined, envWithRoles('222222222:editor'));

				expect(deleteRow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
			});

			it('a viewer confirming a create-kind flow is refused; insertRow is never called', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow({ value: '10.0.0.12' }));

				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

				expect(insertRow).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
			});

			it('a viewer confirming an edit-kind flow is refused; updateCells is never called', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingFlow({ value: 'nuevo valor' }));

				await runWebhook(telegramCallback(333333333, 1, 60, encodeCb(['y'])), undefined, envWithRoles('333333333:viewer'));

				expect(updateCells).not.toHaveBeenCalled();
				expect(bodyOf(0)).toMatchObject({ show_alert: true, text: INSUFFICIENT_ROLE });
			});

			it('an admin confirming a delete-kind flow still succeeds (regression)', async () => {
				vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow({ key: '10.0.0.5' }));
				vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 6, row: ['10.0.0.5', '2026-01-01'] });

				await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])), undefined, envWithRoles('111111111:admin'));

				expect(deleteRow).toHaveBeenCalled();
			});
		});

		describe('menu-level filtering: hide what a role cannot use, rather than show-then-error', () => {
			it('a viewer opening the equipo action selector sees Consultar and Listar but not Editar', async () => {
				await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['d', 'e'])), undefined, envWithRoles('333333333:viewer'));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.slice(0, -1).flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Consultar', 'Listar']);
			});

			it('an editor opening the equipo action selector sees Consultar, Editar, Listar and Crear', async () => {
				await runWebhook(telegramCallback(222222222, 1, 77, encodeCb(['d', 'e'])), undefined, envWithRoles('222222222:editor'));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.slice(0, -1).flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Consultar', 'Editar', 'Listar', 'Crear']);
				expect(buttons[3].callback_data).toBe(encodeCb(['a', '/ne']));
			});

			it('a viewer opening the ip-libre action selector sees only Listar, not Crear', async () => {
				await runWebhook(telegramCallback(333333333, 1, 77, encodeCb(['d', 'f'])), undefined, envWithRoles('333333333:viewer'));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.slice(0, -1).flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Listar']);
			});

			it('an editor opening the ip-libre action selector sees Listar and Crear', async () => {
				await runWebhook(telegramCallback(222222222, 1, 77, encodeCb(['d', 'f'])), undefined, envWithRoles('222222222:editor'));

				const buttons = bodyOf(0).reply_markup.inline_keyboard.slice(0, -1).flat();
				expect(buttons.map((b: { text: string }) => b.text)).toEqual(['Listar', 'Crear']);
			});

			it("a viewer's consultar card has no Editar shortcut, only Ver más (view-only) and the Menú row", async () => {
				const row = DOMAINS.equipo.fields.map((_, i) => (i === keyIndexOf(DOMAINS.equipo) ? 'KEY1' : `value-${i}`));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramUpdate(333333333, 1, '/ce KEY1'), undefined, envWithRoles('333333333:viewer'));

				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([
					[{ text: '➕ Ver más', callback_data: encodeCb(['vm', 'e', 'KEY1']) }],
					[{ text: '◀ Menú', callback_data: encodeCb(['m']) }],
				]);
			});

			it("an editor's consultar card still has the Editar shortcut (regression)", async () => {
				const row = DOMAINS.equipo.fields.map((_, i) => (i === keyIndexOf(DOMAINS.equipo) ? 'KEY1' : `value-${i}`));
				vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [row] });

				await runWebhook(telegramUpdate(222222222, 1, '/ce KEY1'), undefined, envWithRoles('222222222:editor'));

				expect(bodyOf(0).reply_markup.inline_keyboard[0]).toEqual([{ text: '✏️ Editar', callback_data: encodeCb(['v', 'e', 'KEY1']) }]);
			});

			it('an editor tapping a listed ip-libre row sees just the IP and Menú row, no Borrar button', async () => {
				await runWebhook(telegramCallback(222222222, 1, 50, encodeCb(['c', 'f', '10.0.0.5'])), undefined, envWithRoles('222222222:editor'));

				expect(bodyOf(0).reply_markup.inline_keyboard).toEqual([[{ text: '◀ Menú', callback_data: encodeCb(['m']) }]]);
			});

			it('an admin tapping a listed ip-libre row still sees the Borrar button (regression)', async () => {
				await runWebhook(telegramCallback(111111111, 1, 50, encodeCb(['c', 'f', '10.0.0.5'])), undefined, envWithRoles('111111111:admin'));

				expect(bodyOf(0).reply_markup.inline_keyboard[0]).toEqual([{ text: '🗑️ Borrar', callback_data: encodeCb(['b', 'f', '10.0.0.5']) }]);
			});
		});

	});

	describe('audit log', () => {
		it('a confirmed edit logs an audit entry with the "campo: anterior → nuevo" detail and a human-readable user label', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ domain: 'equipo', key: 'EQ-01', fieldId: 'usuario', value: 'Juan Nuevo' }));
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 9, row: ['Juan Actual', 'x', 'x', 'x', 'x', 'x', 'EQ-01'] });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Juan', username: 'jperez' }));

			expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
				userId: '111111111',
				userLabel: 'Juan (id:111111111)',
				action: 'editar',
				domain: 'equipo',
				key: 'EQ-01',
				detail: 'Usuario: Juan Actual → Juan Nuevo',
			});
		});

		it('a confirmed crear logs an audit entry with the created IP as both key and detail', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingCreateFlow({ value: '10.0.0.10' }));
			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });

			await runWebhook(telegramCallback(222222222, 1, 60, encodeCb(['y']), { first_name: 'Ana' }));

			expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
				userId: '222222222',
				userLabel: 'Ana (id:222222222)',
				action: 'crear',
				domain: 'ip-libre',
				key: '10.0.0.10',
				detail: '10.0.0.10',
			});
		});

		it('a confirmed borrar logs an audit entry with the deleted IP as both key and detail', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingDeleteFlow({ key: '10.0.0.5' }));
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 6, row: ['10.0.0.5', '2026-01-01'] });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { first_name: 'Admin' }));

			expect(logAction).toHaveBeenCalledWith('fake-access-token', testEnv.SHEET_ID, {
				userId: '111111111',
				userLabel: 'Admin (id:111111111)',
				action: 'borrar',
				domain: 'ip-libre',
				key: '10.0.0.5',
				detail: '10.0.0.5',
			});
		});

		it('falls back to "@username (id:...)" for the user label when first_name is absent', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ value: 'nuevo valor' }));
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 9, row: DOMAINS.equipo.fields.map(() => 'x') });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y']), { username: 'jperez' }));

			expect(logAction).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.objectContaining({ userLabel: '@jperez (id:111111111)' }),
			);
		});

		it('falls back to just "(id:...)" for the user label when neither first_name nor username is present', async () => {
			vi.mocked(getFlow).mockResolvedValue(pendingFlow({ value: 'nuevo valor' }));
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 9, row: DOMAINS.equipo.fields.map(() => 'x') });

			await runWebhook(telegramCallback(111111111, 1, 60, encodeCb(['y'])));

			expect(logAction).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.objectContaining({ userLabel: '(id:111111111)' }),
			);
		});

		it('consultar and listar never log an audit entry', async () => {
			vi.mocked(findRowByKey).mockResolvedValue({ rowNumber: 5, row: DOMAINS.equipo.fields.map((_, i) => `value-${i}`) });
			await runWebhook(telegramUpdate(111111111, 1, '/ce KEY1'));

			vi.mocked(fetchRows).mockResolvedValue({ header: [], rows: [] });
			await runWebhook(telegramUpdate(111111111, 1, '/le'));

			expect(logAction).not.toHaveBeenCalled();
		});
	});
});
