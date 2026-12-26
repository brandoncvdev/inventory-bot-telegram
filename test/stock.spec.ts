import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	addStock,
	adjustStock,
	consumeStock,
	countAvailable,
	stockForColor,
	ensureStockSheet,
	findAllStockUnits,
	STOCK_SHEET_TITLE,
} from '../src/stock';

const TOKEN = 'fake-access-token';
const SHEET_ID = 'test-sheet-id';
const HEADER = ['IP', 'MODELO', 'NEGRO', 'AZUL', 'ROSA', 'AMARILLO', 'ULTIMA ACTUALIZACION'];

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

function valuesResponse(rows: string[][]) {
	return jsonResponse({ values: rows });
}

describe('stock.ts', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('ensureStockSheet', () => {
		it('does nothing (no structural write) when the tab already exists', async () => {
			fetchSpy.mockResolvedValue(metadataWith(['Control QR', STOCK_SHEET_TITLE]));

			await ensureStockSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('creates the sheet and writes the 7-column header when the tab is missing', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await ensureStockSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			const [, valuesInit] = fetchSpy.mock.calls[2];
			const body = JSON.parse((valuesInit as RequestInit).body as string);
			expect(body.values).toEqual([HEADER]);
		});

		it('throws when the addSheet batchUpdate fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureStockSheet(TOKEN, SHEET_ID)).rejects.toThrow();
		});
	});

	describe('addStock', () => {
		it('appends a new row for a printer never seen before, with only that color filled in', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStock(TOKEN, SHEET_ID, { ip: '172.16.1.28', modelo: 'X4300LX', color: 'azul', cantidad: 1, fecha: '2026-09-18' });

			const [, init] = fetchSpy.mock.calls[2];
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.values[0]).toEqual(['172.16.1.28', 'X4300LX', '', '1', '', '', '2026-09-18']);
		});

		it('increments only that color when the printer already has a row, leaving other colors untouched', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.28', 'X4300LX', '', '1', '2', '', '2026-09-14']]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStock(TOKEN, SHEET_ID, { ip: '172.16.1.28', modelo: 'X4300LX', color: 'rosa', cantidad: 3, fecha: '2026-09-18' });

			const [, init] = fetchSpy.mock.calls[2];
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Stock de Consumibles'!E2", values: [['5']] }, // 2 + 3
					{ range: "'Stock de Consumibles'!G2", values: [['2026-09-18']] },
				]),
			);
			// AZUL (D2) untouched.
			expect(body.data).not.toEqual(expect.arrayContaining([expect.objectContaining({ range: "'Stock de Consumibles'!D2" })]));
		});

		it('creates the sheet first when missing, then writes', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(valuesResponse([HEADER]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStock(TOKEN, SHEET_ID, { ip: '10.0.0.1', modelo: 'HP-2055', color: 'negro', cantidad: 1, fecha: '2026-09-18' });

			expect(fetchSpy).toHaveBeenCalledTimes(5);
		});

		it('throws (does not swallow) when the write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(
				addStock(TOKEN, SHEET_ID, { ip: '10.0.0.1', modelo: 'HP-2055', color: 'negro', cantidad: 1, fecha: '2026-09-18' }),
			).rejects.toThrow();
		});
	});

	describe('countAvailable', () => {
		it("returns the color's own count for that printer and hasAnyRecord=true when the cell is set", async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER, ['172.16.1.28', 'X4300LX', '', '1', '2', '', '2026-09-14']]));

			const result = await countAvailable(TOKEN, SHEET_ID, '172.16.1.28', 'rosa');

			expect(result).toEqual({ total: 2, hasAnyRecord: true });
		});

		it('hasAnyRecord=false when the printer has a row but that color was never recorded (blank cell)', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER, ['172.16.1.28', 'X4300LX', '', '1', '2', '', '2026-09-14']]));

			const result = await countAvailable(TOKEN, SHEET_ID, '172.16.1.28', 'amarillo');

			expect(result).toEqual({ total: 0, hasAnyRecord: false });
		});

		it('hasAnyRecord=false when the printer has no row at all', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			const result = await countAvailable(TOKEN, SHEET_ID, '10.0.0.99', 'negro');

			expect(result).toEqual({ total: 0, hasAnyRecord: false });
		});
	});

	describe('stockForColor', () => {
		const rows = [
			['172.16.1.72', 'E73130', '2', '', '', '', '2026-12-01'],
			['172.16.1.61', 'E73130', '1', '', '', '', '2026-12-01'],
			['172.16.1.201 ', ' e73130 ', '3', '', '', '', '2026-12-01'],
			['172.16.1.28', 'X4300LX', '9', '1', '', '', '2026-12-01'],
		];

		it("returns this printer's own count and the sum of other printers with the same MODELO (trim/case-insensitive)", () => {
			expect(stockForColor(rows, '172.16.1.72', 'E73130', 'negro')).toEqual({ own: 2, compatible: 4 });
		});

		it('never counts other models as compatible', () => {
			expect(stockForColor(rows, '172.16.1.28', 'X4300LX', 'negro')).toEqual({ own: 9, compatible: 0 });
		});

		it('a printer with no stock row still sees compatible stock', () => {
			expect(stockForColor(rows, '172.16.1.99', 'E73130', 'negro')).toEqual({ own: 0, compatible: 6 });
		});

		it('blank MODELO means no compatible stock at all', () => {
			expect(stockForColor(rows, '172.16.1.99', '', 'negro')).toEqual({ own: 0, compatible: 0 });
		});
	});

	describe('consumeStock', () => {
		it('decrements that color by 1 and updates ULTIMA ACTUALIZACION, returns true', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14']]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await consumeStock(TOKEN, SHEET_ID, '172.16.1.72', 'negro');

			expect(result).toBe(true);
			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Stock de Consumibles'!C2", values: [['2']] },
					expect.objectContaining({ range: "'Stock de Consumibles'!G2" }),
				]),
			);
		});

		it('returns false (no write) when the printer has no row', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await consumeStock(TOKEN, SHEET_ID, '10.0.0.99', 'negro')).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('returns false (no write) when that color is already 0 or blank', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER, ['172.16.1.72', 'E73130', '0', '', '', '', '2026-09-14']]));

			expect(await consumeStock(TOKEN, SHEET_ID, '172.16.1.72', 'negro')).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws (does not swallow) when the write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14']]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(consumeStock(TOKEN, SHEET_ID, '172.16.1.72', 'negro')).rejects.toThrow();
		});
	});

	describe('adjustStock', () => {
		it('applies a positive delta to that color on an existing row, updating MODELO and ULTIMA ACTUALIZACION, returns before/after', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.28', 'X4300LX', '', '1', '2', '', '2026-09-14']]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await adjustStock(TOKEN, SHEET_ID, { ip: '172.16.1.28', modelo: 'X4300LX', color: 'rosa', delta: 2, fecha: '2026-09-18' });

			expect(result).toEqual({ before: 2, after: 4 });
			expect(fetchSpy).toHaveBeenCalledTimes(3);
			const body = JSON.parse((fetchSpy.mock.calls[2][1] as RequestInit).body as string);
			expect(body.data).toEqual([
				{ range: "'Stock de Consumibles'!B2", values: [['X4300LX']] },
				{ range: "'Stock de Consumibles'!E2", values: [['4']] },
				{ range: "'Stock de Consumibles'!G2", values: [['2026-09-18']] },
			]);
		});

		it('applies a negative delta down to exactly 0', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14']]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await adjustStock(TOKEN, SHEET_ID, { ip: '172.16.1.72', modelo: 'E73130', color: 'negro', delta: -3, fecha: '2026-09-18' });

			expect(result).toEqual({ before: 3, after: 0 });
			const body = JSON.parse((fetchSpy.mock.calls[2][1] as RequestInit).body as string);
			expect(body.data).toEqual(expect.arrayContaining([{ range: "'Stock de Consumibles'!C2", values: [['0']] }]));
		});

		it('refuses (returns false, no write) when the delta would leave the color negative', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.72', 'E73130', '1', '', '', '', '2026-09-14']]));

			const result = await adjustStock(TOKEN, SHEET_ID, { ip: '172.16.1.72', modelo: 'E73130', color: 'negro', delta: -2, fecha: '2026-09-18' });

			expect(result).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			expect(fetchSpy.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.method === undefined)).toBe(true);
		});

		it('appends a new row with that color = delta when a positive delta hits a printer with no row', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await adjustStock(TOKEN, SHEET_ID, { ip: '10.0.0.1', modelo: 'HP-2055', color: 'amarillo', delta: 2, fecha: '2026-09-18' });

			expect(result).toEqual({ before: 0, after: 2 });
			const [url, init] = fetchSpy.mock.calls[2];
			expect(url).toContain(':append');
			expect(JSON.parse((init as RequestInit).body as string).values[0]).toEqual(['10.0.0.1', 'HP-2055', '', '', '', '2', '2026-09-18']);
		});

		it('refuses (returns false, no write) a negative delta when the printer has no row', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE])).mockResolvedValueOnce(valuesResponse([HEADER]));

			const result = await adjustStock(TOKEN, SHEET_ID, { ip: '10.0.0.1', modelo: 'HP-2055', color: 'negro', delta: -1, fecha: '2026-09-18' });

			expect(result).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
		});

		it('throws (does not swallow) when the write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith([STOCK_SHEET_TITLE]))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14']]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(
				adjustStock(TOKEN, SHEET_ID, { ip: '172.16.1.72', modelo: 'E73130', color: 'negro', delta: 1, fecha: '2026-09-18' }),
			).rejects.toThrow();
		});
	});

	describe('findAllStockUnits', () => {
		it('returns every row in the order stored', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14'],
					['172.16.1.28', 'X4300LX', '', '1', '2', '', '2026-09-14'],
				]),
			);

			expect(await findAllStockUnits(TOKEN, SHEET_ID)).toEqual([
				['172.16.1.72', 'E73130', '3', '', '', '', '2026-09-14'],
				['172.16.1.28', 'X4300LX', '', '1', '2', '', '2026-09-14'],
			]);
		});

		it('returns an empty array when the tab has no data rows', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await findAllStockUnits(TOKEN, SHEET_ID)).toEqual([]);
		});
	});

});
