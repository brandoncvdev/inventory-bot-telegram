import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ensureTonerSheet,
	findAllTonerReadings,
	findTonerReadingsByIp,
	isLowToner,
	logTonerReading,
	type TonerReadingEntry,
} from '../src/toner';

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

const BASE_ENTRY: TonerReadingEntry = {
	ip: '172.16.1.099',
	negro: 80,
	capturadoPor: 'Juan Perez (id:111111111)',
};

describe('toner.ts', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('ensureTonerSheet', () => {
		it('does nothing (no structural write) when the "Lecturas de Tóner" tab already exists', async () => {
			fetchSpy.mockResolvedValue(metadataWith(['Control QR', 'Impresoras', 'Lecturas de Tóner']));

			await ensureTonerSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`,
			);
			expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
		});

		it('creates the "Lecturas de Tóner" sheet via addSheet and writes the header row when the tab is missing', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR', 'Impresoras']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await ensureTonerSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(3);

			const [batchUrl, batchInit] = fetchSpy.mock.calls[1];
			expect(batchUrl).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`);
			expect((batchInit as RequestInit).method).toBe('POST');
			const batchBody = JSON.parse((batchInit as RequestInit).body as string);
			expect(batchBody).toEqual({ requests: [{ addSheet: { properties: { title: 'Lecturas de Tóner' } } }] });

			const [valuesUrl, valuesInit] = fetchSpy.mock.calls[2];
			expect(valuesUrl).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Lecturas de Tóner'!A1:G1")}?valueInputOption=USER_ENTERED`,
			);
			expect((valuesInit as RequestInit).method).toBe('PUT');
			const valuesBody = JSON.parse((valuesInit as RequestInit).body as string);
			expect(valuesBody).toEqual({
				range: "'Lecturas de Tóner'!A1:G1",
				values: [['FECHA', 'IP', 'NEGRO %', 'AZUL %', 'ROSA %', 'AMARILLO %', 'CAPTURADO POR']],
			});
		});

		it('throws and does not attempt the header write when the addSheet batchUpdate fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureTonerSheet(TOKEN, SHEET_ID)).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(2);
		});

		it('throws when the header values write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureTonerSheet(TOKEN, SHEET_ID)).rejects.toThrow();
		});
	});

	describe('logTonerReading', () => {
		it('appends a B/N-shaped row (AZUL/ROSA/AMARILLO left blank) via values:append', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Lecturas de Tóner'])).mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logTonerReading(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Lecturas de Tóner'!A:G")}:append?valueInputOption=USER_ENTERED`,
			);
			expect((init as RequestInit).method).toBe('POST');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.values).toHaveLength(1);
			const [fecha, ip, negro, azul, rosa, amarillo, capturadoPor] = body.values[0];
			expect(fecha).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(ip).toBe('172.16.1.099');
			expect(negro).toBe('80');
			expect(azul).toBe('');
			expect(rosa).toBe('');
			expect(amarillo).toBe('');
			expect(capturadoPor).toBe('Juan Perez (id:111111111)');
		});

		it('appends a COLOR-shaped row with all four percentages filled', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Lecturas de Tóner'])).mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logTonerReading(TOKEN, SHEET_ID, { ip: '172.16.1.028', negro: 92, azul: 32, rosa: 27, amarillo: 93, capturadoPor: 'Ana' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.values[0]).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), '172.16.1.028', '92', '32', '27', '93', 'Ana']);
		});

		it('stores a qualitative NEGRO status ("bajo") as-is, for B/N units that never give a percentage', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Lecturas de Tóner'])).mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logTonerReading(TOKEN, SHEET_ID, { ...BASE_ENTRY, negro: 'bajo' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.values[0][2]).toBe('bajo');
		});

		it('uses the given fecha override instead of today (needed for backdating the historical seed)', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Lecturas de Tóner'])).mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logTonerReading(TOKEN, SHEET_ID, { ...BASE_ENTRY, fecha: '2026-08-10' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.values[0][0]).toBe('2026-08-10');
		});

		it('creates the "Lecturas de Tóner" sheet first when missing, then appends the row', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await logTonerReading(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(4);
			const [appendUrl] = fetchSpy.mock.calls[3];
			expect(appendUrl).toContain(':append');
		});

		it('throws (does not swallow) when the append request fails -- this write must never look like it succeeded', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Lecturas de Tóner'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(logTonerReading(TOKEN, SHEET_ID, BASE_ENTRY)).rejects.toThrow();
		});

		it('throws (does not swallow) when ensureTonerSheet itself fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(logTonerReading(TOKEN, SHEET_ID, BASE_ENTRY)).rejects.toThrow();
		});
	});

	describe('findTonerReadingsByIp', () => {
		it('returns only the rows matching the given IP, in the order stored (chronological, oldest first)', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['FECHA', 'IP', 'NEGRO %', 'AZUL %', 'ROSA %', 'AMARILLO %', 'CAPTURADO POR'],
						['2026-08-01', '172.16.1.099', '80', '', '', '', 'Juan'],
						['2026-08-01', '172.16.1.028', '92', '32', '27', '93', 'Juan'],
						['2026-09-01', '172.16.1.099', '60', '', '', '', 'Ana'],
					],
				}),
			);

			const rows = await findTonerReadingsByIp(TOKEN, SHEET_ID, '172.16.1.099');

			expect(rows).toEqual([
				['2026-08-01', '172.16.1.099', '80', '', '', '', 'Juan'],
				['2026-09-01', '172.16.1.099', '60', '', '', '', 'Ana'],
			]);
		});

		it('returns an empty array when there are no readings for the IP', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ values: [['FECHA', 'IP']] }));

			expect(await findTonerReadingsByIp(TOKEN, SHEET_ID, '10.0.0.1')).toEqual([]);
		});
	});

	describe('findAllTonerReadings', () => {
		it('returns every row in the order stored (chronological, oldest first), regardless of IP', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['FECHA', 'IP', 'NEGRO %', 'AZUL %', 'ROSA %', 'AMARILLO %', 'CAPTURADO POR'],
						['2026-08-01', '172.16.1.099', '80', '', '', '', 'Juan'],
						['2026-08-01', '172.16.1.028', '92', '32', '27', '93', 'Juan'],
						['2026-09-01', '172.16.1.099', '60', '', '', '', 'Ana'],
					],
				}),
			);

			const rows = await findAllTonerReadings(TOKEN, SHEET_ID);

			expect(rows).toEqual([
				['2026-08-01', '172.16.1.099', '80', '', '', '', 'Juan'],
				['2026-08-01', '172.16.1.028', '92', '32', '27', '93', 'Juan'],
				['2026-09-01', '172.16.1.099', '60', '', '', '', 'Ana'],
			]);
		});

		it('returns an empty array when the tab has no data rows', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ values: [['FECHA', 'IP']] }));

			expect(await findAllTonerReadings(TOKEN, SHEET_ID)).toEqual([]);
		});
	});

	describe('isLowToner', () => {
		it.each([
			[19, true],
			[20, false],
			[0, true],
			[21, false],
			[100, false],
		])('isLowToner(%i) with the default threshold (20) === %s', (value, expected) => {
			expect(isLowToner(value)).toBe(expected);
		});

		it('honors a custom threshold', () => {
			expect(isLowToner(45, 50)).toBe(true);
			expect(isLowToner(55, 50)).toBe(false);
		});

		it('treats "bajo" as always low and "bien" as never low, regardless of threshold', () => {
			expect(isLowToner('bajo')).toBe(true);
			expect(isLowToner('bien')).toBe(false);
			expect(isLowToner('bajo', 5)).toBe(true);
			expect(isLowToner('bien', 100)).toBe(false);
		});
	});
});
