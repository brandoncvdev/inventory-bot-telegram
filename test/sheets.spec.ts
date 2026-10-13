import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOMAINS } from '../src/domains';
import {
	deleteRow,
	ensureHeader,
	fetchRows,
	findRowByKey,
	findRowsByField,
	getSheetNumericId,
	insertRow,
	updateCells,
} from '../src/sheets';

const TOKEN = 'fake-access-token';
const SHEET_ID = 'test-sheet-id';

function jsonResponse(body: unknown, ok = true) {
	return {
		ok,
		json: async () => body,
		text: async () => JSON.stringify(body),
	} as Response;
}

describe('sheets.ts', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('fetchRows', () => {
		it('requests the quoted + encoded range for the domain and splits header from data rows', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['usuario', 'ip', 'mac address', 'hostname', 'direccion', 'subdireccion', 'no-control'],
						['jperez', '10.0.0.1', '00:11:22:33:44:55', 'PC-01', 'Piso 3', 'Sistemas', 'EQ-01'],
					],
				}),
			);

			const result = await fetchRows(TOKEN, SHEET_ID, DOMAINS.equipo);

			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Inventario Equipos'!A:X")}`,
			);
			expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
			expect(result.header).toEqual(['usuario', 'ip', 'mac address', 'hostname', 'direccion', 'subdireccion', 'no-control']);
			expect(result.rows).toEqual([['jperez', '10.0.0.1', '00:11:22:33:44:55', 'PC-01', 'Piso 3', 'Sistemas', 'EQ-01']]);
		});

		it('builds a safe encoded URL for the Impresoras domain whose header contains "#"', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [['IP', 'UBICACION', 'SERIE', 'MARCA', 'MODELO', 'TIPO', '# CONTROL', 'DIRECCION']],
				}),
			);

			await fetchRows(TOKEN, SHEET_ID, DOMAINS.impresora);

			const [url] = fetchSpy.mock.calls[0];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Impresoras'!A:H")}`);
			expect(url as string).not.toContain('#');
		});
	});

	describe('findRowByKey', () => {
		it('returns null when the key is not found', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ values: [['usuario', 'no-control']] }));

			expect(await findRowByKey(TOKEN, SHEET_ID, DOMAINS.equipo, 'NOPE')).toBeNull();
		});

		it('regression: tolerates a stray leading/trailing space in the real cell value or the search key', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['usuario', 'ip', 'mac address', 'hostname', 'direccion', 'subdireccion', 'no-control'],
						['jperez', 'a', 'b', 'c', 'd', 'e', ' EQ-01 '],
					],
				}),
			);

			const expected = { rowNumber: 2, row: ['jperez', 'a', 'b', 'c', 'd', 'e', ' EQ-01 '] };
			expect(await findRowByKey(TOKEN, SHEET_ID, DOMAINS.equipo, 'EQ-01')).toEqual(expected);
			expect(await findRowByKey(TOKEN, SHEET_ID, DOMAINS.equipo, ' EQ-01 ')).toEqual(expected);
		});

		it('resolves rowNumber as dataIndex + 2, skipping the header row -- and finds the key by keyFieldId (last column), not index 0', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['usuario', 'ip', 'mac address', 'hostname', 'direccion', 'subdireccion', 'no-control'],
						['a', 'b', 'c', 'd', 'e', 'f', 'EQ-01'],
						['g', 'h', 'i', 'j', 'k', 'l', 'EQ-02'],
					],
				}),
			);

			const found = await findRowByKey(TOKEN, SHEET_ID, DOMAINS.equipo, 'EQ-02');

			expect(found).toEqual({ rowNumber: 3, row: ['g', 'h', 'i', 'j', 'k', 'l', 'EQ-02'] });
		});

		it('regression: a lookup key equal to the header text does NOT resolve to row 1', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['usuario', 'ip', 'mac address', 'hostname', 'direccion', 'subdireccion', 'no-control'],
						['weird-but-real-value', 'b', 'c', 'd', 'e', 'f', 'no-control'],
					],
				}),
			);

			const found = await findRowByKey(TOKEN, SHEET_ID, DOMAINS.equipo, 'no-control');

			expect(found).toEqual({ rowNumber: 2, row: ['weird-but-real-value', 'b', 'c', 'd', 'e', 'f', 'no-control'] });
		});
	});

	describe('findRowsByField', () => {
		it('returns case-insensitive substring matches on the given field, skipping the header row', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					values: [
						['USUARIO', 'IP', 'MAC ADDRESS', 'HOSTNAME', 'DIRECCION', 'SUBDIRECCION', 'NO. CONTROL'],
						['Juan Perez', 'a', 'm1', 'b', 'c', 'd', 'EQ-01'],
						['Ana Lopez', 'e', 'm2', 'f', 'g', 'h', 'EQ-02'],
						['juan gomez', 'i', 'm3', 'j', 'k', 'l', 'EQ-03'],
					],
				}),
			);

			const matches = await findRowsByField(TOKEN, SHEET_ID, DOMAINS.equipo, 'usuario', 'juan');

			expect(matches).toEqual([
				{ rowNumber: 2, row: ['Juan Perez', 'a', 'm1', 'b', 'c', 'd', 'EQ-01'] },
				{ rowNumber: 4, row: ['juan gomez', 'i', 'm3', 'j', 'k', 'l', 'EQ-03'] },
			]);
		});

		it('returns an empty array when no row matches', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ values: [['header'], ['EQ-01', 'Ana']] }));

			expect(await findRowsByField(TOKEN, SHEET_ID, DOMAINS.equipo, 'usuario', 'zzz')).toEqual([]);
		});

		it('returns an empty array for an unknown fieldId', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ values: [['header'], ['EQ-01', 'Ana']] }));

			expect(await findRowsByField(TOKEN, SHEET_ID, DOMAINS.equipo, 'not-a-field', 'ana')).toEqual([]);
		});
	});

	describe('ensureHeader', () => {
		it('does nothing and reports the current value when the header already matches (tolerant of case/whitespace)', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({ values: [['IP', 'NOMBRE', 'SISTEMA', ' ultima actualizacion ', 'ESTADO', 'DIRECCION', 'NOTAS']] }),
			);

			const result = await ensureHeader(TOKEN, SHEET_ID, DOMAINS.servidor, 'ultima-actualizacion');

			expect(result).toEqual({ before: ' ultima actualizacion ', wrote: false });
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('writes the expected header text into the derived cell when missing/different, and reports what it did', async () => {
			fetchSpy
				.mockResolvedValueOnce(jsonResponse({ values: [['IP', 'NOMBRE', 'SISTEMA', '', 'ESTADO', 'DIRECCION', 'NOTAS']] }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			const result = await ensureHeader(TOKEN, SHEET_ID, DOMAINS.servidor, 'ultima-actualizacion');

			expect(result).toEqual({ before: '', wrote: true });
			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Servidores'!D1")}?valueInputOption=USER_ENTERED`,
			);
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body).toEqual({ range: "'Servidores'!D1", values: [['ULTIMA ACTUALIZACION']] });
		});
	});

	describe('getSheetNumericId', () => {
		it('resolves the numeric sheetId for the tab matching by title', async () => {
			fetchSpy.mockResolvedValue(
				jsonResponse({
					sheets: [{ properties: { sheetId: 0, title: 'Control QR' } }, { properties: { sheetId: 987654, title: 'IPs Libres' } }],
				}),
			);

			const numericId = await getSheetNumericId(TOKEN, SHEET_ID, 'IPs Libres');

			expect(numericId).toBe(987654);
			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=${encodeURIComponent('sheets.properties(sheetId,title)')}`,
			);
			expect((init as RequestInit).headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
		});

		it('throws when no sheet tab matches the given title', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ sheets: [{ properties: { sheetId: 0, title: 'Control QR' } }] }));

			await expect(getSheetNumericId(TOKEN, SHEET_ID, 'IPs Libres')).rejects.toThrow(/IPs Libres/);
		});
	});

	describe('insertRow', () => {
		it('resolves the numeric sheetId, inserts a blank row via batchUpdate insertDimension, then writes the row values', async () => {
			fetchSpy
				.mockResolvedValueOnce(jsonResponse({ sheets: [{ properties: { sheetId: 42, title: 'IPs Libres' } }] }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await insertRow(TOKEN, SHEET_ID, DOMAINS['ip-libre'], 3, ['10.0.0.9', '2026-01-01']);

			const [batchUrl, batchInit] = fetchSpy.mock.calls[1];
			expect(batchUrl).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`);
			expect((batchInit as RequestInit).method).toBe('POST');
			const batchBody = JSON.parse((batchInit as RequestInit).body as string);
			expect(batchBody).toEqual({
				requests: [
					{
						insertDimension: {
							range: { sheetId: 42, dimension: 'ROWS', startIndex: 2, endIndex: 3 },
							inheritFromBefore: false,
						},
					},
				],
			});

			const [valuesUrl, valuesInit] = fetchSpy.mock.calls[2];
			expect(valuesUrl).toBe(
				`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'IPs Libres'!A3:B3")}?valueInputOption=USER_ENTERED`,
			);
			expect((valuesInit as RequestInit).method).toBe('PUT');
			const valuesBody = JSON.parse((valuesInit as RequestInit).body as string);
			expect(valuesBody).toEqual({ range: "'IPs Libres'!A3:B3", values: [['10.0.0.9', '2026-01-01']] });
		});

		it('throws and does not attempt the values write when the structural insert fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(jsonResponse({ sheets: [{ properties: { sheetId: 42, title: 'IPs Libres' } }] }))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(insertRow(TOKEN, SHEET_ID, DOMAINS['ip-libre'], 3, ['10.0.0.9', '2026-01-01'])).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(2);
		});
	});

	describe('deleteRow', () => {
		it('resolves the numeric sheetId and deletes the row via batchUpdate deleteDimension', async () => {
			fetchSpy
				.mockResolvedValueOnce(jsonResponse({ sheets: [{ properties: { sheetId: 42, title: 'IPs Libres' } }] }))
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await deleteRow(TOKEN, SHEET_ID, DOMAINS['ip-libre'], 5);

			expect(fetchSpy).toHaveBeenCalledTimes(2);
			const [batchUrl, batchInit] = fetchSpy.mock.calls[1];
			expect(batchUrl).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}:batchUpdate`);
			expect((batchInit as RequestInit).method).toBe('POST');
			const body = JSON.parse((batchInit as RequestInit).body as string);
			expect(body).toEqual({
				requests: [
					{
						deleteDimension: {
							range: { sheetId: 42, dimension: 'ROWS', startIndex: 4, endIndex: 5 },
						},
					},
				],
			});
		});

		it('throws when the structural delete fails', async () => {
			fetchSpy
				.mockResolvedValueOnce(jsonResponse({ sheets: [{ properties: { sheetId: 42, title: 'IPs Libres' } }] }))
				.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, false));

			await expect(deleteRow(TOKEN, SHEET_ID, DOMAINS['ip-libre'], 5)).rejects.toThrow();
		});
	});

	describe('updateCells', () => {
		it('refuses to write when the fetched header row does not match the domain schema', async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ values: [['totally', 'different', 'header']] }));

			await expect(updateCells(TOKEN, SHEET_ID, DOMAINS.equipo, 5, [{ fieldId: 'usuario', value: 'Juan' }])).rejects.toThrow();

			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});

		it('sends a values:batchUpdate request shaped from the field id -> column mapping', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					jsonResponse({
						values: [['USUARIO', 'IP', 'MAC ADDRESS', 'HOSTNAME', 'DIRECCION', 'SUBDIRECCION', 'NO. CONTROL']],
					}),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await updateCells(TOKEN, SHEET_ID, DOMAINS.equipo, 5, [{ fieldId: 'usuario', value: 'Juan Perez' }]);

			const [url, init] = fetchSpy.mock.calls[1];
			expect(url).toBe(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`);
			expect((init as RequestInit).method).toBe('POST');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body).toEqual({
				valueInputOption: 'USER_ENTERED',
				data: [{ range: "'Inventario Equipos'!A5", values: [['Juan Perez']] }],
			});
		});

		it('regression: tolerates case/whitespace differences in the live header row without refusing the write', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					jsonResponse({
						// Real Sheet headers are uppercase with irregular spacing; the schema in
						// domains.ts must not have to match byte-for-byte for the write to proceed.
						values: [[' usuario ', 'ip', 'mac address', 'hostname', 'direccion', 'subdireccion', ' no. control ']],
					}),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await expect(updateCells(TOKEN, SHEET_ID, DOMAINS.equipo, 5, [{ fieldId: 'usuario', value: 'Juan' }])).resolves.not.toThrow();
		});

		it("equipo's view-only extra columns (H..X) don't gate the write: a drifted/missing extra header still lets core fields be edited", async () => {
			fetchSpy
				.mockResolvedValueOnce(
					jsonResponse({
						values: [['USUARIO', 'IP', 'MAC ADDRESS', 'HOSTNAME', 'DIRECCION', 'SUBDIRECCION', 'NO. CONTROL', 'Revisado?', 'MARCA']],
					}),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await updateCells(TOKEN, SHEET_ID, DOMAINS.equipo, 5, [{ fieldId: 'hostname', value: 'PC-01' }]);

			const body = JSON.parse((fetchSpy.mock.calls[1][1] as RequestInit).body as string);
			expect(body.data).toEqual([{ range: "'Inventario Equipos'!D5", values: [['PC-01']] }]);
		});

		it('insertRow writes an appended equipo row across A..X (24 cells), so the extras land blank, never shifted', async () => {
			fetchSpy
				.mockResolvedValueOnce(jsonResponse({ sheets: [{ properties: { sheetId: 7, title: 'Inventario Equipos' } }] }))
				.mockResolvedValueOnce(jsonResponse({}))
				.mockResolvedValueOnce(jsonResponse({}));
			const values = DOMAINS.equipo.fields.map((f) => (f.id === 'usuario' ? 'Juan' : ''));

			await insertRow(TOKEN, SHEET_ID, DOMAINS.equipo, 10, values);

			const body = JSON.parse((fetchSpy.mock.calls[2][1] as RequestInit).body as string);
			expect(body.range).toBe("'Inventario Equipos'!A10:X10");
			expect(body.values[0]).toHaveLength(24);
		});

		it('regression: writes a field whose sheet header contains "#" (Impresoras) using the derived column, never the raw header text', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					jsonResponse({
						values: [['IP', 'UBICACION', 'SERIE', 'MARCA', 'MODELO', 'TIPO', '# CONTROL', 'DIRECCION']],
					}),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await updateCells(TOKEN, SHEET_ID, DOMAINS.impresora, 12, [{ fieldId: 'no-control', value: 'CTRL-99' }]);

			const [, init] = fetchSpy.mock.calls[1];
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data[0].range).toBe("'Impresoras'!G12");
			expect(body.data[0].range).not.toContain('#');
		});

		it('writes the TIPO field (Impresoras) at its real column, between MODELO and # CONTROL', async () => {
			fetchSpy
				.mockResolvedValueOnce(
					jsonResponse({
						values: [['IP', 'UBICACION', 'SERIE', 'MARCA', 'MODELO', 'TIPO', '# CONTROL', 'DIRECCION']],
					}),
				)
				.mockResolvedValueOnce(jsonResponse({ spreadsheetId: SHEET_ID }));

			await updateCells(TOKEN, SHEET_ID, DOMAINS.impresora, 12, [{ fieldId: 'tipo', value: 'COLOR' }]);

			const [, init] = fetchSpy.mock.calls[1];
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.data[0].range).toBe("'Impresoras'!F12");
		});
	});
});
