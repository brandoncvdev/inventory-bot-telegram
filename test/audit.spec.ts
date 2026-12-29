import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureAuditSheet, logAction, type AuditLogEntry } from '../src/audit';
import { nowInTimezone } from '../src/config';

const TOKEN = 'fake-access-token';
const SHEET_ID = 'test-sheet-id';

function jsonResponse(body: unknown, ok = true) {
	return {
		ok,
		json: async () => body,
		text: async () => JSON.stringify(body),
	} as Response;
}

function metadataWith(titles: string[]) {
	return jsonResponse({ sheets: titles.map((title, i) => ({ properties: { sheetId: i, title } })) });
}

const BASE_ENTRY: AuditLogEntry = {
	userId: '111111111',
	userLabel: 'Juan Perez (id:111111111)',
	action: 'editar',
	domain: 'equipo',
	key: 'EQ-01',
	detail: 'Usuario: Ana → Juan',
};

describe('audit.ts', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('nowInTimezone (FECHA stamp)', () => {
		it('formats as "YYYY-MM-DD HH:mm" in the configured timezone (default America/Mexico_City)', () => {
			expect(nowInTimezone()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
		});
	});

	describe('ensureAuditSheet', () => {
		it('does nothing (no structural write) when the "Auditoría" tab already exists', async () => {
			fetchSpy.mockResolvedValue(metadataWith(['Control QR', 'Servidores', 'Auditoría']));

			await ensureAuditSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`,
			);
			expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
		});

		it('creates the "Auditoría" sheet via addSheet and writes the header row when the tab is missing', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR', 'Servidores']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await ensureAuditSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(3);

			const [batchUrl, batchInit] = fetchSpy.mock.calls[1];
			expect(batchUrl).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`);
			expect((batchInit as RequestInit).method).toBe('POST');
			const batchBody = JSON.parse((batchInit as RequestInit).body as string);
			expect(batchBody).toEqual({ requests: [{ addSheet: { properties: { title: 'Auditoría' } } }] });

			const [valuesUrl, valuesInit] = fetchSpy.mock.calls[2];
			expect(valuesUrl).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Auditoría'!A1:F1")}?valueInputOption=USER_ENTERED`,
			);
			expect((valuesInit as RequestInit).method).toBe('PUT');
			const valuesBody = JSON.parse((valuesInit as RequestInit).body as string);
			expect(valuesBody).toEqual({
				range: "'Auditoría'!A1:F1",
				values: [['FECHA', 'USUARIO', 'ACCION', 'DOMINIO', 'CLAVE', 'DETALLE']],
			});
		});

		it('throws and does not attempt the header write when the addSheet batchUpdate fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureAuditSheet(TOKEN, SHEET_ID)).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(2);
		});

		it('throws when the header values write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureAuditSheet(TOKEN, SHEET_ID)).rejects.toThrow();
		});
	});

	describe('logAction', () => {
		it('appends one row shaped from the entry via values:append, FECHA stamped in America/Mexico_City', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Auditoría'])).mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logAction(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Auditoría'!A:F")}:append?valueInputOption=USER_ENTERED`,
			);
			expect((init as RequestInit).method).toBe('POST');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.values).toHaveLength(1);
			const [fecha, usuario, accion, dominio, clave, detalle] = body.values[0];
			expect(fecha).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
			expect(usuario).toBe('Juan Perez (id:111111111)');
			expect(accion).toBe('editar');
			expect(dominio).toBe('equipo');
			expect(clave).toBe('EQ-01');
			expect(detalle).toBe('Usuario: Ana → Juan');
		});

		it('creates the "Auditoría" sheet first when missing, then appends the row (ensureAuditSheet runs before every log)', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logAction(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(4);
			const [appendUrl] = fetchSpy.mock.calls[3];
			expect(appendUrl).toContain(':append');
		});

		it('never throws when the underlying request fails, and reports the failure via console.error instead (never blocks the primary action confirmation)', async () => {
			const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			fetchSpy.mockResolvedValueOnce(metadataWith(['Auditoría'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(logAction(TOKEN, SHEET_ID, BASE_ENTRY)).resolves.toBeUndefined();

			expect(consoleErrorSpy).toHaveBeenCalled();
		});

		it('never throws when ensureAuditSheet itself fails (e.g. addSheet fails)', async () => {
			const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(logAction(TOKEN, SHEET_ID, BASE_ENTRY)).resolves.toBeUndefined();

			expect(consoleErrorSpy).toHaveBeenCalled();
		});
	});
});
