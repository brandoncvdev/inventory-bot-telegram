import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { areasErrorMessage, loadEquipoAreas, parseAreasTab } from '../src/areas';
import { EQUIPO_AREAS } from '../src/equipoControl';

const TOKEN = 'fake-access-token';
const SHEET_ID = 'test-sheet-id';
const HEADER = ['PREFIJO', 'NOMBRE', 'ETIQUETA'];

function jsonResponse(body: unknown, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
		text: async () => JSON.stringify(body),
	} as Response;
}

describe('parseAreasTab', () => {
	it('reads PREFIJO/NOMBRE/ETIQUETA in row order, trimming every cell and uppercasing PREFIJO', () => {
		const result = parseAreasTab([
			[' prefijo ', 'Nombre', ' ETIQUETA'],
			[' ADM ', ' Dirección de Ejemplo ', ' Ejemplo '],
			['ops', 'Operaciones Demo', 'Operaciones'],
		]);

		expect(result).toEqual({
			ok: true,
			areas: [
				{ prefix: 'ADM', name: 'Dirección de Ejemplo', short: 'Ejemplo' },
				{ prefix: 'OPS', name: 'Operaciones Demo', short: 'Operaciones' },
			],
		});
	});

	it('skips fully blank rows (missing or whitespace-only cells)', () => {
		const result = parseAreasTab([HEADER, [], ['  ', '', ' '], ['ADM', 'Administración Demo', 'Administración'], ['']]);

		expect(result).toEqual({ ok: true, areas: [{ prefix: 'ADM', name: 'Administración Demo', short: 'Administración' }] });
	});

	it('uses NOMBRE as the button label when ETIQUETA is blank', () => {
		expect(parseAreasTab([HEADER, ['ADM', 'Administración Demo']])).toEqual({
			ok: true,
			areas: [{ prefix: 'ADM', name: 'Administración Demo', short: 'Administración Demo' }],
		});
	});

	it.each<[string, string[][], string]>([
		['an empty tab', [], 'la fila 1 debe tener los encabezados PREFIJO | NOMBRE | ETIQUETA'],
		[
			'a header mismatch',
			[
				['PREFIJO', 'ETIQUETA', 'NOMBRE'],
				['ADM', 'X', 'Y'],
			],
			'la fila 1 debe tener los encabezados PREFIJO | NOMBRE | ETIQUETA',
		],
		['no data rows', [HEADER], 'no tiene ninguna área debajo del encabezado'],
		['only blank data rows', [HEADER, ['', '', '']], 'no tiene ninguna área debajo del encabezado'],
		['an empty PREFIJO', [HEADER, ['ADM', 'Administración Demo', ''], ['', 'Operaciones Demo', 'Ops']], 'la fila 3 no tiene PREFIJO'],
		[
			'a PREFIJO with non-letters',
			[HEADER, ['AD-M', 'Administración Demo', '']],
			'el PREFIJO "AD-M" de la fila 2 no es válido (solo letras A-Z sin acentos, máximo 10)',
		],
		[
			'a PREFIJO with accents',
			[HEADER, ['ÁREA', 'Administración Demo', '']],
			'el PREFIJO "ÁREA" de la fila 2 no es válido (solo letras A-Z sin acentos, máximo 10)',
		],
		[
			'a PREFIJO longer than 10 letters',
			[HEADER, ['ABCDEFGHIJK', 'Administración Demo', '']],
			'el PREFIJO "ABCDEFGHIJK" de la fila 2 no es válido (solo letras A-Z sin acentos, máximo 10)',
		],
		[
			'a duplicate PREFIJO (case-insensitive)',
			[HEADER, ['ADM', 'Administración Demo', ''], ['OPS', 'Operaciones Demo', ''], [' adm ', 'Otra', '']],
			'el PREFIJO "ADM" está repetido en las filas 2 y 4',
		],
		['an empty NOMBRE', [HEADER, ['ADM', '  ', 'Administración']], 'la fila 2 no tiene NOMBRE'],
	])('rejects %s with a row-specific Spanish error', (_label, values, error) => {
		expect(parseAreasTab(values)).toEqual({ ok: false, error });
	});

	it('accepts a 10-letter PREFIJO', () => {
		expect(parseAreasTab([HEADER, ['ABCDEFGHIJ', 'Demo', '']])).toEqual({
			ok: true,
			areas: [{ prefix: 'ABCDEFGHIJ', name: 'Demo', short: 'Demo' }],
		});
	});
});

describe('areasErrorMessage', () => {
	it('wraps the detail in a message that names the tab and says how to fix it', () => {
		expect(areasErrorMessage('la fila 2 no tiene NOMBRE')).toBe(
			'La pestaña "Áreas" tiene un problema: la fila 2 no tiene NOMBRE. Corrígela en la hoja y vuelve a intentar.',
		);
	});
});

describe('loadEquipoAreas', () => {
	let fetchSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, 'fetch');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("requests the quoted + encoded 'Áreas'!A:C range and parses it", async () => {
		fetchSpy.mockResolvedValue(jsonResponse({ values: [HEADER, ['ADM', 'Administración Demo', 'Administración']] }));

		const result = await loadEquipoAreas(TOKEN, SHEET_ID);

		expect(fetchSpy).toHaveBeenCalledWith(
			`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/${encodeURIComponent("'Áreas'!A:C")}`,
			{ headers: { Authorization: `Bearer ${TOKEN}` } },
		);
		expect(result).toEqual({ ok: true, areas: [{ prefix: 'ADM', name: 'Administración Demo', short: 'Administración' }] });
	});

	it('falls back to the demo áreas when the tab does not exist (HTTP 400 "Unable to parse range")', async () => {
		fetchSpy.mockResolvedValue(jsonResponse({ error: { code: 400, message: "Unable to parse range: 'Áreas'!A:C" } }, 400));

		expect(await loadEquipoAreas(TOKEN, SHEET_ID)).toEqual({ ok: true, areas: [...EQUIPO_AREAS] });
	});

	it('throws (does not fall back to demo áreas) on an HTTP 400 that is not a missing tab', async () => {
		fetchSpy.mockResolvedValue(jsonResponse({ error: { code: 400, message: 'Request contains an invalid argument.' } }, 400));

		await expect(loadEquipoAreas(TOKEN, SHEET_ID)).rejects.toThrow('Failed to read "Áreas" tab');
	});

	it('reports (does not fall back) when the tab exists but has no rows at all', async () => {
		fetchSpy.mockResolvedValue(jsonResponse({ range: "'Áreas'!A1:C1000" }));

		expect(await loadEquipoAreas(TOKEN, SHEET_ID)).toEqual({
			ok: false,
			error: 'la fila 1 debe tener los encabezados PREFIJO | NOMBRE | ETIQUETA',
		});
	});

	it('throws on any other non-ok response', async () => {
		fetchSpy.mockResolvedValue(jsonResponse({ error: { code: 403, message: 'forbidden' } }, 403));

		await expect(loadEquipoAreas(TOKEN, SHEET_ID)).rejects.toThrow('Failed to read "Áreas" tab');
	});
});
