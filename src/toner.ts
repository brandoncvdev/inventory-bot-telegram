import { quoteSheetName } from './domains';

export const TONER_SHEET_TITLE = 'Lecturas de Tóner';
const TONER_HEADER = ['FECHA', 'IP', 'NEGRO %', 'AZUL %', 'ROSA %', 'AMARILLO %', 'CAPTURADO POR'];
const TONER_RANGE = `${quoteSheetName(TONER_SHEET_TITLE)}!A:G`;

export interface TonerReadingEntry {
	ip: string;
	negro: number;
	/** Only meaningful for a COLOR printer -- left blank in the sheet otherwise. */
	azul?: number;
	rosa?: number;
	amarillo?: number;
	capturadoPor: string;
	/**
	 * Overrides the FECHA cell (defaults to today in America/Mexico_City).
	 * Not part of a live Crear flow's input -- it exists so the historical
	 * seed (/admin_seed_lecturas_toner) can backdate real past readings.
	 */
	fecha?: string;
}

/** "YYYY-MM-DD" in America/Mexico_City -- a small local helper rather than
 * importing index.ts's private todayInMexicoCity (which would be a circular
 * import) or audit.ts's nowInMexicoCity (which also stamps a time, and this
 * column is date-only), same reasoning as audit.ts's own nowInMexicoCity
 * comment for not reusing index.ts's version as-is. */
function todayInMexicoCity(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
}

/**
 * Confirms the "Lecturas de Tóner" tab exists, creating it (structure, not
 * just a header cell) if it doesn't. Idempotent and cheap to call before
 * every log -- same shape as audit.ts's ensureAuditSheet.
 */
export async function ensureTonerSheet(accessToken: string, sheetId: string): Promise<void> {
	const fields = encodeURIComponent('sheets.properties(sheetId,title)');
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=${fields}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { sheets?: { properties: { sheetId: number; title: string } }[] };
	const exists = data.sheets?.some((sheet) => sheet.properties.title === TONER_SHEET_TITLE);
	if (exists) return;

	const batchRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ requests: [{ addSheet: { properties: { title: TONER_SHEET_TITLE } } }] }),
	});
	if (!batchRes.ok) throw new Error(`Failed to create "${TONER_SHEET_TITLE}" sheet: ${await batchRes.text()}`);

	const headerRange = `${quoteSheetName(TONER_SHEET_TITLE)}!A1:G1`;
	const valuesRes = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(headerRange)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ range: headerRange, values: [TONER_HEADER] }),
		},
	);
	if (!valuesRes.ok) throw new Error(`Failed to write "${TONER_SHEET_TITLE}" header: ${await valuesRes.text()}`);
}

/**
 * Appends one toner-reading row. Unlike audit.ts's logAction (which fires
 * *after* an already-successful primary write and so swallows its own
 * errors), this append IS the primary write for the toner-reading feature:
 * a failure here must propagate so the caller can tell the user the reading
 * was not recorded.
 */
export async function logTonerReading(accessToken: string, sheetId: string, entry: TonerReadingEntry): Promise<void> {
	await ensureTonerSheet(accessToken, sheetId);

	const row = [
		entry.fecha ?? todayInMexicoCity(),
		entry.ip,
		String(entry.negro),
		entry.azul !== undefined ? String(entry.azul) : '',
		entry.rosa !== undefined ? String(entry.rosa) : '',
		entry.amarillo !== undefined ? String(entry.amarillo) : '',
		entry.capturadoPor,
	];

	const res = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(TONER_RANGE)}:append?valueInputOption=USER_ENTERED`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ values: [row] }),
		},
	);
	if (!res.ok) throw new Error(`Failed to append toner reading: ${await res.text()}`);
}

/**
 * Fetches every row of the "Lecturas de Tóner" tab and returns the ones
 * matching `ip` (column B), in the order stored -- chronological, oldest
 * first. This is an append-only log, not a maintained-sorted list, so
 * "most recent first" is the display layer's job (reverse before paging).
 */
export async function findTonerReadingsByIp(accessToken: string, sheetId: string, ip: string): Promise<string[][]> {
	const range = encodeURIComponent(TONER_RANGE);
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const [, ...rows] = data.values || [];
	return rows.filter((row) => row[1] === ip);
}

/**
 * Forward-compatible primitive for the not-yet-built low-toner alert
 * (Phase 2's Reportes domain). Phase 1 only uses this to append an
 * informational warning to a Crear flow's confirmation message -- it never
 * creates a report on its own.
 */
export function isLowToner(value: number, threshold = 20): boolean {
	return value < threshold;
}
