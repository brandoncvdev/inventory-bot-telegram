import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	addStock,
	consumeStock,
	countAvailable,
	ensureStockSheet,
	findAllStockUnits,
	migrateStockPorModeloColor,
	type StockEntry,
} from '../src/stock';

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

function valuesResponse(rows: string[][]) {
	return jsonResponse({ values: rows });
}

const HEADER = ['MODELO', 'COLOR', 'CANTIDAD', 'ULTIMA ACTUALIZACION'];

const BASE_ENTRY: StockEntry = {
	modelo: 'HP-2055',
	color: 'negro',
	cantidad: 1,
	fecha: '2026-09-01',
};

describe('stock.ts', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('ensureStockSheet', () => {
		it('does nothing (no structural write) when the "Stock de Consumibles" tab already exists', async () => {
			fetchSpy.mockResolvedValue(metadataWith(['Control QR', 'Impresoras', 'Stock de Consumibles']));

			await ensureStockSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`,
			);
			expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
		});

		it('creates the "Stock de Consumibles" sheet via addSheet and writes the new 4-column header when the tab is missing', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR', 'Impresoras']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await ensureStockSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(3);

			const [batchUrl, batchInit] = fetchSpy.mock.calls[1];
			expect(batchUrl).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`);
			expect((batchInit as RequestInit).method).toBe('POST');
			const batchBody = JSON.parse((batchInit as RequestInit).body as string);
			expect(batchBody).toEqual({ requests: [{ addSheet: { properties: { title: 'Stock de Consumibles' } } }] });

			const [valuesUrl, valuesInit] = fetchSpy.mock.calls[2];
			expect(valuesUrl).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Stock de Consumibles'!A1:D1")}?valueInputOption=USER_ENTERED`,
			);
			expect((valuesInit as RequestInit).method).toBe('PUT');
			const valuesBody = JSON.parse((valuesInit as RequestInit).body as string);
			expect(valuesBody).toEqual({ range: "'Stock de Consumibles'!A1:D1", values: [HEADER] });
		});

		it('throws and does not attempt the header write when the addSheet batchUpdate fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureStockSheet(TOKEN, SHEET_ID)).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(2);
		});

		it('throws when the header values write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureStockSheet(TOKEN, SHEET_ID)).rejects.toThrow();
		});
	});

	describe('addStock', () => {
		it('appends a new row when no row exists yet for this MODELO+COLOR', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Stock de Consumibles'])).mockResolvedValueOnce(valuesResponse([HEADER]));
			fetchSpy.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStock(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			const [url, init] = fetchSpy.mock.calls[2];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Stock de Consumibles'!A:D")}:append?valueInputOption=USER_ENTERED`,
			);
			expect((init as RequestInit).method).toBe('POST');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.values).toEqual([['HP-2055', 'negro', '1', '2026-09-01']]);
		});

		it('increments CANTIDAD and overwrites ULTIMA ACTUALIZACION when a row already exists for this MODELO+COLOR', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Stock de Consumibles']))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['HP-2055', 'negro', '3', '2026-08-01']]));
			fetchSpy.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStock(TOKEN, SHEET_ID, { modelo: 'HP-2055', color: 'negro', cantidad: 2, fecha: '2026-09-05' });

			const [url, init] = fetchSpy.mock.calls[2];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Stock de Consumibles'!C2", values: [['5']] },
					{ range: "'Stock de Consumibles'!D2", values: [['2026-09-05']] },
				]),
			);
		});

		it('creates the "Stock de Consumibles" sheet first when missing, then appends the row', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(valuesResponse([HEADER]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStock(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(5);
			const [appendUrl] = fetchSpy.mock.calls[4];
			expect(appendUrl).toContain(':append');
		});

		it('throws (does not swallow) when the append request fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Stock de Consumibles']))
				.mockResolvedValueOnce(valuesResponse([HEADER]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(addStock(TOKEN, SHEET_ID, BASE_ENTRY)).rejects.toThrow();
		});

		it('throws (does not swallow) when the upsert batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Stock de Consumibles']))
				.mockResolvedValueOnce(valuesResponse([HEADER, ['HP-2055', 'negro', '3', '2026-08-01']]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(addStock(TOKEN, SHEET_ID, BASE_ENTRY)).rejects.toThrow();
		});
	});

	describe('countAvailable', () => {
		it('reports hasAnyRecord=false, total=0 when no row matches modelo+color at all', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER, ['HP-2055', 'azul', '4', '2026-09-01']]));

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro');

			expect(result).toEqual({ total: 0, hasAnyRecord: false });
		});

		it('hasAnyRecord is true even when CANTIDAD is 0 -- distinct from "never configured"', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER, ['HP-2055', 'negro', '0', '2026-09-01']]));

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro');

			expect(result).toEqual({ total: 0, hasAnyRecord: true });
		});

		it('returns the row\'s CANTIDAD as total when a row matches modelo+color', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([HEADER, ['HP-2055', 'negro', '7', '2026-09-01'], ['HP-2055', 'azul', '2', '2026-09-01']]),
			);

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro');

			expect(result).toEqual({ total: 7, hasAnyRecord: true });
		});
	});

	describe('consumeStock', () => {
		it('returns false and writes nothing when no row matches modelo+color', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER]));

			const result = await consumeStock(TOKEN, SHEET_ID, 'HP-2055', 'negro');

			expect(result).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('returns false and writes nothing when the matching row has CANTIDAD <= 0 (never goes negative)', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER, ['HP-2055', 'negro', '0', '2026-09-01']]));

			const result = await consumeStock(TOKEN, SHEET_ID, 'HP-2055', 'negro');

			expect(result).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('decrements CANTIDAD by 1 and updates ULTIMA ACTUALIZACION to today when stock is available', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['HP-2055', 'negro', '3', '2026-08-01']]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await consumeStock(TOKEN, SHEET_ID, 'HP-2055', 'negro');

			expect(result).toBe(true);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Stock de Consumibles'!C2", values: [['2']] },
					{ range: "'Stock de Consumibles'!D2", values: [[expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)]] },
				]),
			);
		});

		it('throws (does not swallow) when the batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['HP-2055', 'negro', '3', '2026-08-01']]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(consumeStock(TOKEN, SHEET_ID, 'HP-2055', 'negro')).rejects.toThrow();
		});
	});

	describe('findAllStockUnits', () => {
		it('returns every MODELO+COLOR row in the order stored', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([HEADER, ['HP-2055', 'negro', '3', '2026-09-01'], ['HP-3055', 'azul', '1', '2026-09-02']]),
			);

			const rows = await findAllStockUnits(TOKEN, SHEET_ID);

			expect(rows).toEqual([
				['HP-2055', 'negro', '3', '2026-09-01'],
				['HP-3055', 'azul', '1', '2026-09-02'],
			]);
		});

		it('returns an empty array when the tab has no data rows', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await findAllStockUnits(TOKEN, SHEET_ID)).toEqual([]);
		});
	});

	describe('migrateStockPorModeloColor (TEMPORARY, for /admin_migrate_stock_por_modelo)', () => {
		const OLD_HEADER = ['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO'];

		// The exact real production data (16 rows, all ESTADO=disponible) that
		// motivated this migration -- see the task brief. Must aggregate to
		// exactly 10 groups summing to 16 units.
		const REAL_OLD_ROWS = [
			['2026-09-14', 'E73130', 'negro', '172.16.1.72', '', 'disponible', '', ''],
			['2026-09-14', 'E62555', 'negro', '172.16.1.77', '', 'disponible', '', ''],
			['2026-09-14', '6255', 'negro', '172.16.1.98', '', 'disponible', '', ''],
			['2026-09-14', 'E62555', 'negro', '172.16.1.186', '', 'disponible', '', ''],
			['2026-09-14', 'E73130', 'negro', '172.16.1.202', '', 'disponible', '', ''],
			['2026-09-14', 'E82550', 'negro', '172.16.1.215', '', 'disponible', '', ''],
			['2026-09-14', '4535', 'negro', '172.16.1.222', '', 'disponible', '', ''],
			['2026-09-14', 'E73130', 'negro', '172.16.1.169', '', 'disponible', '', ''],
			['2026-09-14', 'X4300LX', 'azul', '172.16.1.28', '', 'disponible', '', ''],
			['2026-09-14', 'X4300LX', 'rosa', '172.16.1.28', '', 'disponible', '', ''],
			['2026-09-14', 'X4300LX', 'rosa', '172.16.1.203', '', 'disponible', '', ''],
			['2026-09-14', 'E77830', 'negro', '172.16.1.220', '', 'disponible', '', ''],
			['2026-09-14', 'T730', 'negro', '172.16.1.170', '', 'disponible', '', ''],
			['2026-09-14', 'X4300LX', 'amarillo', '172.16.1.44', '', 'disponible', '', ''],
			['2026-09-14', 'X4300LX', 'amarillo', '172.16.1.203', '', 'disponible', '', ''],
			['2026-09-14', 'X4300LX', 'rosa', '172.16.1.203', '', 'disponible', '', ''],
		];

		function byKey(groups: { modelo: string; color: string; cantidad: number }[]): Record<string, number> {
			return Object.fromEntries(groups.map((g) => [`${g.modelo}|${g.color}`, g.cantidad]));
		}

		it('aggregates the exact real 16-row old-shape fixture into exactly 10 groups summing to 16 units', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([OLD_HEADER, ...REAL_OLD_ROWS]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await migrateStockPorModeloColor(TOKEN, SHEET_ID);

			expect(result.status).toBe('migrated');
			if (result.status !== 'migrated') throw new Error('unreachable');
			expect(result.groups).toHaveLength(10);
			expect(result.groups.reduce((sum, g) => sum + g.cantidad, 0)).toBe(16);
			expect(byKey(result.groups)).toEqual({
				'E73130|negro': 3,
				'E62555|negro': 2,
				'6255|negro': 1,
				'E82550|negro': 1,
				'4535|negro': 1,
				'E77830|negro': 1,
				'T730|negro': 1,
				'X4300LX|azul': 1,
				'X4300LX|rosa': 3,
				'X4300LX|amarillo': 2,
			});
			expect(result.groups.every((g) => g.ultimaActualizacion === '2026-09-14')).toBe(true);

			// Clear then write header+rows, in that order, never before validating.
			const [clearUrl, clearInit] = fetchSpy.mock.calls[1];
			expect(clearUrl).toContain(':clear');
			expect((clearInit as RequestInit).method).toBe('POST');

			const [writeUrl, writeInit] = fetchSpy.mock.calls[2];
			expect(writeUrl).toContain(encodeURIComponent("'Stock de Consumibles'!A1"));
			const body = JSON.parse((writeInit as RequestInit).body as string);
			expect(body.values[0]).toEqual(['MODELO', 'COLOR', 'CANTIDAD', 'ULTIMA ACTUALIZACION']);
			expect(body.values).toHaveLength(11); // header + 10 groups
		});

		it('rows marked usado contribute 0 to CANTIDAD', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						OLD_HEADER,
						['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', ''],
						['2026-09-02', 'HP-2055', 'negro', '10.0.0.2', '', 'usado', '10.0.0.2', '2026-09-03'],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await migrateStockPorModeloColor(TOKEN, SHEET_ID);

			expect(result.status).toBe('migrated');
			if (result.status !== 'migrated') throw new Error('unreachable');
			expect(byKey(result.groups)).toEqual({ 'HP-2055|negro': 1 });
		});

		it('is a no-op (no write) when the tab already matches the new 4-column header', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER, ['HP-2055', 'negro', '3', '2026-09-01']]));

			const result = await migrateStockPorModeloColor(TOKEN, SHEET_ID);

			expect(result).toEqual({ status: 'already-migrated' });
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('refuses (no write) when the header matches neither the old nor the new shape', async () => {
			const weirdHeader = ['MODELO', 'COLOR', 'ALGO RARO'];
			fetchSpy.mockResolvedValueOnce(valuesResponse([weirdHeader, ['HP-2055', 'negro', 'x']]));

			const result = await migrateStockPorModeloColor(TOKEN, SHEET_ID);

			expect(result).toEqual({ status: 'unrecognized-header', header: weirdHeader });
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});
	});
});
