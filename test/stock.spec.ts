import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addStockUnit, consumeStockUnit, countAvailable, ensureStockSheet, findAllStockUnits, type StockUnitEntry } from '../src/stock';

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

const BASE_ENTRY: StockUnitEntry = {
	modelo: 'HP-2055',
	color: 'negro',
	ipOrigen: '172.16.1.099',
	numeroReporteProveedor: 'PROV-001',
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

		it('creates the "Stock de Consumibles" sheet via addSheet and writes the header row when the tab is missing', async () => {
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
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Stock de Consumibles'!A1:H1")}?valueInputOption=USER_ENTERED`,
			);
			expect((valuesInit as RequestInit).method).toBe('PUT');
			const valuesBody = JSON.parse((valuesInit as RequestInit).body as string);
			expect(valuesBody).toEqual({
				range: "'Stock de Consumibles'!A1:H1",
				values: [['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO']],
			});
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

	describe('addStockUnit', () => {
		it('appends a row with ESTADO=disponible and IP USO/FECHA USO blank, including the given ipOrigen/numeroReporteProveedor', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Stock de Consumibles']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStockUnit(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Stock de Consumibles'!A:H")}:append?valueInputOption=USER_ENTERED`,
			);
			expect((init as RequestInit).method).toBe('POST');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.values).toEqual([['2026-09-01', 'HP-2055', 'negro', '172.16.1.099', 'PROV-001', 'disponible', '', '']]);
		});

		it('leaves IP ORIGEN and # REPORTE PROVEEDOR blank when omitted (manual seed, no origin report)', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Stock de Consumibles']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStockUnit(TOKEN, SHEET_ID, { modelo: 'HP-2055', color: 'negro', fecha: '2026-09-01' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.values).toEqual([['2026-09-01', 'HP-2055', 'negro', '', '', 'disponible', '', '']]);
		});

		it('creates the "Stock de Consumibles" sheet first when missing, then appends the row', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await addStockUnit(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(4);
			const [appendUrl] = fetchSpy.mock.calls[3];
			expect(appendUrl).toContain(':append');
		});

		it('throws (does not swallow) when the append request fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Stock de Consumibles'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(addStockUnit(TOKEN, SHEET_ID, BASE_ENTRY)).rejects.toThrow();
		});
	});

	describe('countAvailable', () => {
		const HEADER = ['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO'];

		it('reports hasAnyRecord=false, total=0, fromThisIp=undefined when no row matches modelo+color at all', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER, ['2026-09-01', 'HP-2055', 'azul', '10.0.0.1', '', 'disponible', '', '']]));

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro', '172.16.1.099');

			expect(result).toEqual({ total: 0, fromThisIp: undefined, hasAnyRecord: false });
		});

		it('counts only disponible rows matching modelo+color (usado rows and other models/colors excluded)', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', ''],
					['2026-09-01', 'HP-2055', 'negro', '10.0.0.2', '', 'disponible', '', ''],
					['2026-09-01', 'HP-2055', 'negro', '10.0.0.3', '', 'usado', '10.0.0.3', '2026-09-02'],
					['2026-09-01', 'HP-2055', 'azul', '10.0.0.4', '', 'disponible', '', ''],
					['2026-09-01', 'HP-3055', 'negro', '10.0.0.5', '', 'disponible', '', ''],
				]),
			);

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro', '10.0.0.9');

			expect(result.total).toBe(2);
			expect(result.hasAnyRecord).toBe(true);
			expect(result.fromThisIp).toBeUndefined();
		});

		it('hasAnyRecord is true even when every matching row is usado (total=0)', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([HEADER, ['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'usado', '10.0.0.1', '2026-09-02']]),
			);

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro', '10.0.0.1');

			expect(result).toEqual({ total: 0, fromThisIp: undefined, hasAnyRecord: true });
		});

		it('fromThisIp finds the disponible row whose IP ORIGEN matches the given ip', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', ''],
					['2026-09-01', 'HP-2055', 'negro', '172.16.1.099', 'PROV-007', 'disponible', '', ''],
				]),
			);

			const result = await countAvailable(TOKEN, SHEET_ID, 'HP-2055', 'negro', '172.16.1.099');

			expect(result.total).toBe(2);
			expect(result.fromThisIp?.row).toEqual(['2026-09-01', 'HP-2055', 'negro', '172.16.1.099', 'PROV-007', 'disponible', '', '']);
			expect(result.fromThisIp?.rowNumber).toBe(3);
		});
	});

	describe('consumeStockUnit', () => {
		const HEADER = ['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO'];

		it('returns false and writes nothing when no disponible row matches modelo+color', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER]));

			const result = await consumeStockUnit(TOKEN, SHEET_ID, 'HP-2055', 'negro', '172.16.1.099');

			expect(result).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('prefers the disponible row whose IP ORIGEN matches consumingIp over other available rows', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', ''],
						['2026-09-01', 'HP-2055', 'negro', '172.16.1.099', 'PROV-007', 'disponible', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await consumeStockUnit(TOKEN, SHEET_ID, 'HP-2055', 'negro', '172.16.1.099');

			expect(result).toBe(true);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			// Row 3 is the one originated for this IP (172.16.1.099) -- it must be the one consumed, not row 2.
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Stock de Consumibles'!F3", values: [['usado']] },
					{ range: "'Stock de Consumibles'!G3", values: [['172.16.1.099']] },
					{ range: "'Stock de Consumibles'!H3", values: [[expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)]] },
				]),
			);
		});

		it('falls back to any disponible row when none originated from consumingIp', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', '']]))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await consumeStockUnit(TOKEN, SHEET_ID, 'HP-2055', 'negro', '172.16.1.099');

			expect(result).toBe(true);
			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Stock de Consumibles'!F2", values: [['usado']] },
					{ range: "'Stock de Consumibles'!G2", values: [['172.16.1.099']] },
				]),
			);
		});

		it('throws (does not swallow) when the batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', '']]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(consumeStockUnit(TOKEN, SHEET_ID, 'HP-2055', 'negro', '172.16.1.099')).rejects.toThrow();
		});
	});

	describe('findAllStockUnits', () => {
		it('returns every row in the order stored (chronological, oldest first) -- display layer reverses for most-recent-first', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO'],
					['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', ''],
					['2026-09-02', 'HP-3055', 'azul', '10.0.0.2', '', 'usado', '10.0.0.2', '2026-09-03'],
				]),
			);

			const rows = await findAllStockUnits(TOKEN, SHEET_ID);

			expect(rows).toEqual([
				['2026-09-01', 'HP-2055', 'negro', '10.0.0.1', '', 'disponible', '', ''],
				['2026-09-02', 'HP-3055', 'azul', '10.0.0.2', '', 'usado', '10.0.0.2', '2026-09-03'],
			]);
		});

		it('returns an empty array when the tab has no data rows', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO']]),
			);

			expect(await findAllStockUnits(TOKEN, SHEET_ID)).toEqual([]);
		});
	});
});
