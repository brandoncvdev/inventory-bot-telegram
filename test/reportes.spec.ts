import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createCorrectivoReport,
	createLimpiezaReport,
	createTintaReport,
	ensureReportesSheet,
	findAllReports,
	findOpenReportsByIp,
	findOpenTintaReportsByIp,
	getReporteRow,
	recordCierre,
	recordEntrega,
	recordInicio,
	recordLevantamiento,
	recordNumeroReporte,
	isReporteClosed,
	updateReporteCampo,
	type CreateTintaReportEntry,
} from '../src/reportes';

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

function appendResponse(updatedRange: string) {
	return jsonResponse({ spreadsheetId: SHEET_ID, updates: { spreadsheetId: SHEET_ID, updatedRange, updatedRows: 1 } });
}

const HEADER = [
	'FECHA',
	'IP',
	'TIPO',
	'COLOR',
	'DESCRIPCION',
	'ESTADO',
	'FECHA LEVANTAMIENTO',
	'# REPORTE PROVEEDOR',
	'FECHA ENTREGA',
	'NOTAS',
];

const BASE_ENTRY: CreateTintaReportEntry = {
	ip: '172.16.1.028',
	modelo: 'HP-2055',
	color: 'negro',
	descripcion: 'Tóner negro bajo (15%)',
};

describe('reportes.ts', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('ensureReportesSheet', () => {
		it('does nothing (no structural write) when the "Reportes" tab already exists', async () => {
			fetchSpy.mockResolvedValue(metadataWith(['Control QR', 'Reportes']));

			await ensureReportesSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('creates the "Reportes" sheet via addSheet and writes the header row when the tab is missing', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await ensureReportesSheet(TOKEN, SHEET_ID);

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			const batchBody = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(batchBody).toEqual({ requests: [{ addSheet: { properties: { title: 'Reportes' } } }] });

			const [valuesUrl, valuesInit] = fetchSpy.mock.calls[2];
			expect(valuesUrl).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Reportes'!A1:J1")}?valueInputOption=USER_ENTERED`,
			);
			const valuesBody = JSON.parse((valuesInit as RequestInit).body as string);
			expect(valuesBody).toEqual({ range: "'Reportes'!A1:J1", values: [HEADER] });
		});

		it('throws when the addSheet batchUpdate fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Control QR'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureReportesSheet(TOKEN, SHEET_ID)).rejects.toThrow();
		});

		it('throws when the header values write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(ensureReportesSheet(TOKEN, SHEET_ID)).rejects.toThrow();
		});
	});

	describe('createTintaReport', () => {
		it('appends a row with TIPO=tinta, ESTADO="pendiente de pedido", and the rest of the lifecycle columns blank', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(appendResponse("'Reportes'!A2:J2"));

			await createTintaReport(TOKEN, SHEET_ID, BASE_ENTRY);

			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Reportes'!A:J")}:append?valueInputOption=USER_ENTERED`,
			);
			const body = JSON.parse((init as RequestInit).body as string);
			const [fecha, ip, tipo, color, descripcion, estado, fechaLevantamiento, numeroReporte, fechaEntrega, notas] = body.values[0];
			expect(fecha).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(ip).toBe('172.16.1.028');
			expect(tipo).toBe('tinta');
			expect(color).toBe('negro');
			expect(estado).toBe('pendiente de pedido');
			expect(fechaLevantamiento).toBe('');
			expect(numeroReporte).toBe('');
			expect(fechaEntrega).toBe('');
			expect(notas).toBe('');
			// COLOR is structured/exact-matchable on its own column -- MODELO has no
			// dedicated column in this schema, so it's folded into DESCRIPCION instead
			// of being silently dropped.
			expect(descripcion).toContain('Tóner negro bajo (15%)');
			expect(descripcion).toContain('HP-2055');
		});

		it('writes an optional numeroReporte into # REPORTE PROVEEDOR while ESTADO stays "pendiente de pedido"', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(appendResponse("'Reportes'!A2:J2"));

			await createTintaReport(TOKEN, SHEET_ID, { ...BASE_ENTRY, numeroReporte: 'PROV-7' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			const [, , tipo, , , estado, fechaLevantamiento, numeroReporte, fechaEntrega] = body.values[0];
			expect(tipo).toBe('tinta');
			expect(estado).toBe('pendiente de pedido');
			expect(fechaLevantamiento).toBe('');
			expect(numeroReporte).toBe('PROV-7');
			expect(fechaEntrega).toBe('');
		});

		it('returns the created row identity, parsed from the append response updatedRange', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(appendResponse("'Reportes'!A7:J7"));

			const created = await createTintaReport(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(created.rowNumber).toBe(7);
			expect(created.row[1]).toBe('172.16.1.028');
		});

		it('creates the "Reportes" sheet first when missing, then appends', async () => {
			fetchSpy
				.mockResolvedValueOnce(metadataWith(['Control QR']))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(appendResponse("'Reportes'!A2:J2"));

			await createTintaReport(TOKEN, SHEET_ID, BASE_ENTRY);

			expect(fetchSpy).toHaveBeenCalledTimes(4);
			expect(fetchSpy.mock.calls[3][0]).toContain(':append');
		});

		it('throws (does not swallow) when the append request fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(createTintaReport(TOKEN, SHEET_ID, BASE_ENTRY)).rejects.toThrow();
		});
	});

	describe('findOpenTintaReportsByIp', () => {
		it('returns tinta reports for the given IP whose ESTADO is not "entregado"', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
					['2026-09-01', '172.16.1.028', 'tinta', 'azul', 'd2', 'esperando entrega', '2026-09-02', 'PROV-1', '', ''],
					['2026-09-01', '172.16.1.028', 'tinta', 'rosa', 'd3', 'entregado', '2026-09-02', 'PROV-2', '2026-09-03', ''],
					['2026-09-01', '10.0.0.5', 'tinta', 'negro', 'd4', 'pendiente de pedido', '', '', '', ''],
				]),
			);

			const found = await findOpenTintaReportsByIp(TOKEN, SHEET_ID, '172.16.1.028');

			expect(found).toHaveLength(2);
			expect(found.map((f) => f.row[3])).toEqual(['negro', 'azul']);
			expect(found[0].rowNumber).toBe(2);
			expect(found[1].rowNumber).toBe(3);
		});

		it('returns an empty array when there are no open reports for the IP', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await findOpenTintaReportsByIp(TOKEN, SHEET_ID, '172.16.1.028')).toEqual([]);
		});
	});

	describe('createLimpiezaReport', () => {
		it('appends a row with TIPO=limpieza, DESCRIPCION="Limpieza G. y Mantenimiento", ESTADO="pendiente", and the hand-typed # de reporte in # REPORTE PROVEEDOR', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(appendResponse("'Reportes'!A2:J2"));

			await createLimpiezaReport(TOKEN, SHEET_ID, { ip: '172.16.1.028', numeroReporte: 'R-001' });

			const [, init] = fetchSpy.mock.calls[1];
			const body = JSON.parse((init as RequestInit).body as string);
			const [fecha, ip, tipo, color, descripcion, estado, fechaLevantamiento, numeroReporte, fechaEntrega, notas] = body.values[0];
			expect(fecha).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(ip).toBe('172.16.1.028');
			expect(tipo).toBe('limpieza');
			expect(color).toBe('');
			expect(descripcion).toBe('Limpieza G. y Mantenimiento');
			expect(estado).toBe('pendiente');
			expect(fechaLevantamiento).toBe('');
			expect(numeroReporte).toBe('R-001');
			expect(fechaEntrega).toBe('');
			expect(notas).toBe('');
		});

		it('returns the created row identity, parsed from the append response updatedRange', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(appendResponse("'Reportes'!A9:J9"));

			const created = await createLimpiezaReport(TOKEN, SHEET_ID, { ip: '172.16.1.028', numeroReporte: 'R-001' });

			expect(created.rowNumber).toBe(9);
		});

		it('throws (does not swallow) when the append request fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(createLimpiezaReport(TOKEN, SHEET_ID, { ip: '172.16.1.028', numeroReporte: 'R-001' })).rejects.toThrow();
		});
	});

	describe('createCorrectivoReport', () => {
		it('appends a row with TIPO=correctivo, DESCRIPCION=the given detalle, ESTADO="pendiente", and the hand-typed # de reporte', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(appendResponse("'Reportes'!A2:J2"));

			await createCorrectivoReport(TOKEN, SHEET_ID, { ip: '172.16.1.028', detalle: 'ADF presenta fallas', numeroReporte: 'R-002' });

			const [, init] = fetchSpy.mock.calls[1];
			const body = JSON.parse((init as RequestInit).body as string);
			const [, ip, tipo, color, descripcion, estado, , numeroReporte] = body.values[0];
			expect(ip).toBe('172.16.1.028');
			expect(tipo).toBe('correctivo');
			expect(color).toBe('');
			expect(descripcion).toBe('ADF presenta fallas');
			expect(estado).toBe('pendiente');
			expect(numeroReporte).toBe('R-002');
		});

		it('throws (does not swallow) when the append request fails', async () => {
			fetchSpy.mockResolvedValueOnce(metadataWith(['Reportes'])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(
				createCorrectivoReport(TOKEN, SHEET_ID, { ip: '172.16.1.028', detalle: 'x', numeroReporte: 'R-003' }),
			).rejects.toThrow();
		});
	});

	describe('findOpenReportsByIp', () => {
		it('excludes "entregado" tinta rows and "cerrado" limpieza/correctivo rows, includes everything else, across mixed TIPOs for the same IP', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
					['2026-09-01', '172.16.1.028', 'tinta', 'rosa', 'd3', 'entregado', '2026-09-02', 'PROV-2', '2026-09-03', ''],
					['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'pendiente', '', '', '', ''],
					['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'cerrado', '2026-09-02', '', '2026-09-03', ''],
					['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF', 'en proceso', '2026-09-02', '', '', ''],
					['2026-09-01', '10.0.0.5', 'tinta', 'negro', 'd4', 'pendiente de pedido', '', '', '', ''],
				]),
			);

			const found = await findOpenReportsByIp(TOKEN, SHEET_ID, '172.16.1.028');

			expect(found).toHaveLength(3);
			expect(found.map((f) => f.row[2])).toEqual(['tinta', 'limpieza', 'correctivo']);
		});

		it('also excludes a hand-typed concluded ESTADO (" Entregado ", "Cerrado")', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', ' Entregado ', '', 'P1', '', ''],
					['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF', 'Cerrado', '', '', '', ''],
				]),
			);

			expect(await findOpenReportsByIp(TOKEN, SHEET_ID, '172.16.1.028')).toEqual([]);
		});

		it('returns an empty array when there are no open reports for the IP', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await findOpenReportsByIp(TOKEN, SHEET_ID, '172.16.1.028')).toEqual([]);
		});
	});

	describe('recordNumeroReporte', () => {
		it('writes only # REPORTE PROVEEDOR (column H) on an open report whose H is blank, and returns true', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'pendiente', '', '', '', '']]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const written = await recordNumeroReporte(TOKEN, SHEET_ID, 2, 'R-010');

			expect(written).toBe(true);
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual([{ range: "'Reportes'!H2", values: [['R-010']] }]);
		});

		it('also works for an open tinta report (ESTADO untouched)', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'esperando entrega', '2026-09-02', '', '', '']]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			expect(await recordNumeroReporte(TOKEN, SHEET_ID, 2, 'PROV-3')).toBe(true);
			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual([{ range: "'Reportes'!H2", values: [['PROV-3']] }]);
		});

		it.each([
			['H already has a number', ['2026-09-01', '172.16.1.028', 'limpieza', '', 'L', 'pendiente', '', 'R-001', '', '']],
			['the limpieza report is cerrado', ['2026-09-01', '172.16.1.028', 'limpieza', '', 'L', 'cerrado', '2026-09-02', '', '2026-09-03', '']],
			['the tinta report is entregado', ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'entregado', '2026-09-02', '', '2026-09-03', '']],
		])('returns false and writes nothing when %s', async (_label, row) => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER, row]));

			expect(await recordNumeroReporte(TOKEN, SHEET_ID, 2, 'R-010')).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('returns false and writes nothing when the row does not exist', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER]));

			expect(await recordNumeroReporte(TOKEN, SHEET_ID, 5, 'R-010')).toBe(false);
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws when the write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF', 'en proceso', '', '', '', '']]))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(recordNumeroReporte(TOKEN, SHEET_ID, 2, 'R-010')).rejects.toThrow();
		});
	});

	describe('isReporteClosed', () => {
		it.each([
			['tinta', 'entregado', true],
			['tinta', ' Entregado ', true],
			['tinta', 'pendiente de pedido', false],
			['tinta', 'esperando entrega', false],
			['limpieza', 'cerrado', true],
			['correctivo', 'Cerrado', true],
			['correctivo', 'en proceso', false],
			['limpieza', 'pendiente', false],
			// S5: "si esta cerrado o entregado ya no se puede editar" -- either word concludes any TIPO.
			['tinta', 'cerrado', true],
			['limpieza', 'Entregado', true],
		])('%s / %s -> %s', (tipo, estado, closed) => {
			expect(isReporteClosed(tipo, estado)).toBe(closed);
		});
	});

	describe('updateReporteCampo', () => {
		const OPEN_TINTA = ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''];
		const OPEN_CORRECTIVO = ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF', 'en proceso', '2026-09-02', 'C1', '', 'nota vieja'];

		it.each([
			['color', OPEN_TINTA, 'azul', "'Reportes'!D2", 'negro'],
			['descripcion', OPEN_TINTA, 'Tóner azul', "'Reportes'!E2", 'd1'],
			['descripcion', OPEN_CORRECTIVO, 'Falla fusor', "'Reportes'!E2", 'ADF'],
			['notas', OPEN_CORRECTIVO, 'nota nueva', "'Reportes'!J2", 'nota vieja'],
			['notas', OPEN_TINTA, 'llamar a proveedor', "'Reportes'!J2", ''],
		] as const)('writes only the %s column of an open report and returns the previous value', async (campo, row, value, range, anterior) => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER, [...row]])).mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await updateReporteCampo(TOKEN, SHEET_ID, 2, campo, value);

			expect(result).toEqual({ anterior });
			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual([{ range, values: [[value]] }]);
		});

		it.each([
			['the tinta report is entregado', 'descripcion', ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'entregado', '2026-09-02', 'P1', '2026-09-03', '']],
			['the limpieza report is cerrado', 'notas', ['2026-09-01', '172.16.1.028', 'limpieza', '', 'L', 'cerrado', '2026-09-02', '', '2026-09-03', '']],
			['color is asked for a non-tinta report', 'color', OPEN_CORRECTIVO],
		] as const)('returns null and writes nothing when %s', async (_label, campo, row) => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER, [...row]]));

			expect(await updateReporteCampo(TOKEN, SHEET_ID, 2, campo, 'x')).toBeNull();
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('returns null and writes nothing when the row does not exist', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER]));

			expect(await updateReporteCampo(TOKEN, SHEET_ID, 7, 'notas', 'x')).toBeNull();
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws when the write fails', async () => {
			fetchSpy.mockResolvedValueOnce(valuesResponse([HEADER, OPEN_TINTA])).mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(updateReporteCampo(TOKEN, SHEET_ID, 2, 'notas', 'x')).rejects.toThrow();
		});
	});

	describe('recordLevantamiento', () => {
		it('writes FECHA LEVANTAMIENTO/# REPORTE PROVEEDOR and sets ESTADO=esperando entrega when the row is pendiente de pedido', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', '']]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await recordLevantamiento(TOKEN, SHEET_ID, 2, { fecha: '2026-09-05', numeroReporteProveedor: 'PROV-9' });

			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Reportes'!G2", values: [['2026-09-05']] },
					{ range: "'Reportes'!H2", values: [['PROV-9']] },
					{ range: "'Reportes'!F2", values: [['esperando entrega']] },
				]),
			);
		});

		it('throws and writes nothing when the row is not pendiente de pedido (defense in depth)', async () => {
			fetchSpy.mockResolvedValueOnce(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'esperando entrega', '2026-09-02', 'PROV-1', '', ''],
				]),
			);

			await expect(recordLevantamiento(TOKEN, SHEET_ID, 2, { fecha: '2026-09-05', numeroReporteProveedor: 'PROV-9' })).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws when the batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', '']]),
				)
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(recordLevantamiento(TOKEN, SHEET_ID, 2, { fecha: '2026-09-05', numeroReporteProveedor: 'PROV-9' })).rejects.toThrow();
		});
	});

	describe('recordEntrega', () => {
		it('writes FECHA ENTREGA and sets ESTADO=entregado when the row is esperando entrega', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'esperando entrega', '2026-09-02', 'PROV-1', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await recordEntrega(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Reportes'!I2", values: [['2026-09-06']] },
					{ range: "'Reportes'!F2", values: [['entregado']] },
				]),
			);
		});

		it('throws and writes nothing when the row is not esperando entrega (defense in depth)', async () => {
			fetchSpy.mockResolvedValueOnce(
				valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', '']]),
			);

			await expect(recordEntrega(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06' })).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws when the batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'esperando entrega', '2026-09-02', 'PROV-1', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(recordEntrega(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06' })).rejects.toThrow();
		});
	});

	describe('recordInicio', () => {
		it('writes FECHA LEVANTAMIENTO (reused as "fecha de inicio") and sets ESTADO=en proceso when the row is pendiente', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'pendiente', '', '', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await recordInicio(TOKEN, SHEET_ID, 2, { fecha: '2026-09-05' });

			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Reportes'!G2", values: [['2026-09-05']] },
					{ range: "'Reportes'!F2", values: [['en proceso']] },
				]),
			);
		});

		it('throws and writes nothing when the row is not pendiente (defense in depth)', async () => {
			fetchSpy.mockResolvedValueOnce(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'en proceso', '2026-09-02', '', '', ''],
				]),
			);

			await expect(recordInicio(TOKEN, SHEET_ID, 2, { fecha: '2026-09-05' })).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws when the batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'pendiente', '', '', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(recordInicio(TOKEN, SHEET_ID, 2, { fecha: '2026-09-05' })).rejects.toThrow();
		});
	});

	describe('recordCierre', () => {
		it('writes FECHA ENTREGA (reused as "fecha de cierre") and sets ESTADO=cerrado when the row is en proceso', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'en proceso', '2026-09-02', '', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await recordCierre(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Reportes'!I2", values: [['2026-09-06']] },
					{ range: "'Reportes'!F2", values: [['cerrado']] },
				]),
			);
			expect(body.data).not.toEqual(expect.arrayContaining([{ range: "'Reportes'!J2", values: [[expect.anything()]] }]));
		});

		it('also writes NOTAS when observaciones are given', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([HEADER, ['2026-09-01', '172.16.1.028', 'correctivo', '', 'ADF', 'en proceso', '2026-09-02', '', '', '']]),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await recordCierre(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06', observaciones: 'Se reemplazó el rodillo' });

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual(
				expect.arrayContaining([
					{ range: "'Reportes'!I2", values: [['2026-09-06']] },
					{ range: "'Reportes'!F2", values: [['cerrado']] },
					{ range: "'Reportes'!J2", values: [['Se reemplazó el rodillo']] },
				]),
			);
		});

		it('throws and writes nothing when the row is not en proceso (defense in depth)', async () => {
			fetchSpy.mockResolvedValueOnce(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'pendiente', '', '', '', ''],
				]),
			);

			await expect(recordCierre(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06' })).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('throws when the batchUpdate write fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					valuesResponse([
						HEADER,
						['2026-09-01', '172.16.1.028', 'limpieza', '', 'Limpieza G. y Mantenimiento', 'en proceso', '2026-09-02', '', '', ''],
					]),
				)
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(recordCierre(TOKEN, SHEET_ID, 2, { fecha: '2026-09-06' })).rejects.toThrow();
		});
	});

	describe('getReporteRow', () => {
		it('returns the row at the given rowNumber', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'esperando entrega', '2026-09-02', 'PROV-1', '', ''],
				]),
			);

			const found = await getReporteRow(TOKEN, SHEET_ID, 2);

			expect(found?.rowNumber).toBe(2);
			expect(found?.row[7]).toBe('PROV-1');
		});

		it('returns undefined when no row exists at that rowNumber', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await getReporteRow(TOKEN, SHEET_ID, 5)).toBeUndefined();
		});
	});

	describe('findAllReports', () => {
		it('returns every row in the order stored (chronological, oldest first)', async () => {
			fetchSpy.mockResolvedValue(
				valuesResponse([
					HEADER,
					['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
					['2026-09-02', '172.16.1.099', 'tinta', 'negro', 'd2', 'entregado', '2026-09-02', 'PROV-2', '2026-09-03', ''],
				]),
			);

			const rows = await findAllReports(TOKEN, SHEET_ID);

			expect(rows).toEqual([
				['2026-09-01', '172.16.1.028', 'tinta', 'negro', 'd1', 'pendiente de pedido', '', '', '', ''],
				['2026-09-02', '172.16.1.099', 'tinta', 'negro', 'd2', 'entregado', '2026-09-02', 'PROV-2', '2026-09-03', ''],
			]);
		});

		it('returns an empty array when the tab has no data rows', async () => {
			fetchSpy.mockResolvedValue(valuesResponse([HEADER]));

			expect(await findAllReports(TOKEN, SHEET_ID)).toEqual([]);
		});
	});
});
