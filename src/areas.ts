import { quoteSheetName } from './domains';
import { EQUIPO_AREAS, type EquipoArea } from './equipoControl';

// Equipos Crear's área picker is configured per deployment in a sheet tab
// named exactly "Áreas" (columns A:C, header PREFIJO | NOMBRE | ETIQUETA, row
// order = button order). Without that tab the bot falls back to the demo
// EQUIPO_AREAS so the public repo still works out of the box; a tab that
// exists but is malformed is reported to the user instead -- it never
// silently falls back to the demo áreas.
export const AREAS_TAB = 'Áreas';
export const AREAS_HEADER = ['PREFIJO', 'NOMBRE', 'ETIQUETA'] as const;
const AREAS_RANGE = `${quoteSheetName(AREAS_TAB)}!A:C`;

// Letters only: the prefix is interpolated into nextNoControl's RegExp
// unescaped. Short: it also travels in callback_data (`['ea', prefix]`),
// which Telegram caps at 64 bytes.
const PREFIX_PATTERN = /^[A-Z]{1,10}$/;

export type AreasResult = { ok: true; areas: EquipoArea[] } | { ok: false; error: string };

/** The chat message for a malformed "Áreas" tab (`error` comes from parseAreasTab). */
export function areasErrorMessage(error: string): string {
	return `La pestaña "${AREAS_TAB}" tiene un problema: ${error}. Corrígela en la hoja y vuelve a intentar.`;
}

/**
 * Validates the raw values of the "Áreas" tab (header row first). Cells are
 * trimmed, fully blank rows are skipped, PREFIJO is uppercased, and a blank
 * ETIQUETA falls back to NOMBRE for the button label. Any other problem is an
 * error naming the sheet row (1-indexed, header = row 1) so it's easy to fix.
 */
export function parseAreasTab(values: string[][]): AreasResult {
	const cell = (row: string[] | undefined, index: number) => (row?.[index] ?? '').trim();
	const [header, ...rows] = values;
	const headerMatches = AREAS_HEADER.every((expected, index) => cell(header, index).toUpperCase() === expected);
	if (!headerMatches) {
		return { ok: false, error: `la fila 1 debe tener los encabezados ${AREAS_HEADER.join(' | ')}` };
	}

	const areas: EquipoArea[] = [];
	const rowOfPrefix = new Map<string, number>();
	for (const [index, row] of rows.entries()) {
		const rowNumber = index + 2;
		const rawPrefix = cell(row, 0);
		const name = cell(row, 1);
		const label = cell(row, 2);
		if (!rawPrefix && !name && !label) continue;

		if (!rawPrefix) return { ok: false, error: `la fila ${rowNumber} no tiene PREFIJO` };
		const prefix = rawPrefix.toUpperCase();
		if (!PREFIX_PATTERN.test(prefix)) {
			return {
				ok: false,
				error: `el PREFIJO "${rawPrefix}" de la fila ${rowNumber} no es válido (solo letras A-Z sin acentos, máximo 10)`,
			};
		}
		const firstRow = rowOfPrefix.get(prefix);
		if (firstRow !== undefined) {
			return { ok: false, error: `el PREFIJO "${prefix}" está repetido en las filas ${firstRow} y ${rowNumber}` };
		}
		if (!name) return { ok: false, error: `la fila ${rowNumber} no tiene NOMBRE` };

		rowOfPrefix.set(prefix, rowNumber);
		areas.push({ prefix, name, short: label || name });
	}

	if (areas.length === 0) return { ok: false, error: 'no tiene ninguna área debajo del encabezado' };
	return { ok: true, areas };
}

/**
 * Reads the deployment's áreas from the "Áreas" tab. A missing tab (the
 * Sheets values API answers 400 "Unable to parse range") means "not
 * configured" and yields the demo EQUIPO_AREAS; any other non-ok response
 * throws like every other sheet read/write.
 */
export async function loadEquipoAreas(accessToken: string, sheetId: string): Promise<AreasResult> {
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(AREAS_RANGE)}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!res.ok) {
		const body = await res.text();
		// Only a missing tab (Sheets answers 400 "Unable to parse range") means
		// "use the demo áreas"; any other failure must surface, never silently
		// swap a real deployment's áreas for the demo ones.
		if (res.status === 400 && body.includes('Unable to parse range')) return { ok: true, areas: [...EQUIPO_AREAS] };
		throw new Error(`Failed to read "${AREAS_TAB}" tab: ${body}`);
	}

	const data = (await res.json()) as { values?: string[][] };
	return parseAreasTab(data.values ?? []);
}
