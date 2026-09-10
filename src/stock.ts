import { quoteSheetName } from './domains';

export const STOCK_SHEET_TITLE = 'Stock de Consumibles';
const STOCK_HEADER = ['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO'];
const STOCK_RANGE = `${quoteSheetName(STOCK_SHEET_TITLE)}!A:H`;

/** Column letters, 0 header row -- kept local rather than a generic columnLetter(index)
 * call since this module (like toner.ts/audit.ts) is a hand-rolled, non-DomainConfig
 * tab and only ever touches these three columns by name. */
const COL = { ESTADO: 'F', IP_USO: 'G', FECHA_USO: 'H' } as const;

export interface StockUnitEntry {
	modelo: string;
	color: string;
	/** Optional: a manually-seeded unit predating the bot may have no known origin report/IP. */
	ipOrigen?: string;
	numeroReporteProveedor?: string;
	fecha: string;
}

export interface FoundStockRow {
	rowNumber: number;
	row: string[];
}

export interface StockAvailability {
	/** Count of ESTADO=disponible rows matching modelo+color. */
	total: number;
	/** A disponible row (if any) matching modelo+color whose IP ORIGEN equals the given ip --
	 * lets the caller say "you have stock of this model AND it's for this exact printer". */
	fromThisIp: FoundStockRow | undefined;
	/** True if ANY row (disponible or usado) exists for modelo+color, regardless of `total`.
	 * Distinct from `total` on purpose: a caller (the toner low-stock check) needs to tell
	 * "nobody has ever configured stock for this model+color" (stay silent) apart from
	 * "stock was configured but is currently exhausted" (total=0, still worth surfacing). */
	hasAnyRecord: boolean;
}

/** "YYYY-MM-DD" in America/Mexico_City -- a small local helper rather than importing
 * index.ts's private todayInMexicoCity (circular import) or reusing another module's
 * as-is, same reasoning as toner.ts's own copy of this helper. */
function todayInMexicoCity(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
}

/**
 * Confirms the "Stock de Consumibles" tab exists, creating it (structure, not just a
 * header cell) if it doesn't. Idempotent and cheap to call before every write -- same
 * shape as audit.ts's ensureAuditSheet / toner.ts's ensureTonerSheet.
 */
export async function ensureStockSheet(accessToken: string, sheetId: string): Promise<void> {
	const fields = encodeURIComponent('sheets.properties(sheetId,title)');
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=${fields}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { sheets?: { properties: { sheetId: number; title: string } }[] };
	const exists = data.sheets?.some((sheet) => sheet.properties.title === STOCK_SHEET_TITLE);
	if (exists) return;

	const batchRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ requests: [{ addSheet: { properties: { title: STOCK_SHEET_TITLE } } }] }),
	});
	if (!batchRes.ok) throw new Error(`Failed to create "${STOCK_SHEET_TITLE}" sheet: ${await batchRes.text()}`);

	const headerRange = `${quoteSheetName(STOCK_SHEET_TITLE)}!A1:H1`;
	const valuesRes = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(headerRange)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ range: headerRange, values: [STOCK_HEADER] }),
		},
	);
	if (!valuesRes.ok) throw new Error(`Failed to write "${STOCK_SHEET_TITLE}" header: ${await valuesRes.text()}`);
}

/**
 * Appends one physical-unit row (ESTADO=disponible, IP USO/FECHA USO blank). This is a
 * ledger of individual units, not a counter -- adding N units means calling this N times.
 */
export async function addStockUnit(accessToken: string, sheetId: string, entry: StockUnitEntry): Promise<void> {
	await ensureStockSheet(accessToken, sheetId);

	const row = [entry.fecha, entry.modelo, entry.color, entry.ipOrigen ?? '', entry.numeroReporteProveedor ?? '', 'disponible', '', ''];

	const res = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(STOCK_RANGE)}:append?valueInputOption=USER_ENTERED`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ values: [row] }),
		},
	);
	if (!res.ok) throw new Error(`Failed to append stock unit: ${await res.text()}`);
}

async function fetchStockRows(accessToken: string, sheetId: string): Promise<FoundStockRow[]> {
	const range = encodeURIComponent(STOCK_RANGE);
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const [, ...rows] = data.values || [];
	return rows.map((row, index) => ({ rowNumber: index + 2, row }));
}

/**
 * Reports how much disponible stock exists for a MODELO+COLOR combination, and whether
 * any of it specifically originated for `ip` (its IP ORIGEN matches) -- see
 * StockAvailability's doc comment for why `hasAnyRecord` is tracked separately from
 * `total`.
 */
export async function countAvailable(
	accessToken: string,
	sheetId: string,
	modelo: string,
	color: string,
	ip: string,
): Promise<StockAvailability> {
	const rows = await fetchStockRows(accessToken, sheetId);
	const matching = rows.filter(({ row }) => row[1] === modelo && row[2] === color);
	const available = matching.filter(({ row }) => row[5] === 'disponible');
	const fromThisIp = available.find(({ row }) => row[3] === ip);

	return { total: available.length, fromThisIp, hasAnyRecord: matching.length > 0 };
}

/**
 * Consumes one disponible unit for MODELO+COLOR, preferring a row whose IP ORIGEN equals
 * `consumingIp` (the unit was originated for this exact printer) over any other available
 * row. Returns false (no write) when nothing is available -- never throws or silently
 * no-ops without telling the caller.
 */
export async function consumeStockUnit(
	accessToken: string,
	sheetId: string,
	modelo: string,
	color: string,
	consumingIp: string,
): Promise<boolean> {
	const rows = await fetchStockRows(accessToken, sheetId);
	const available = rows.filter(({ row }) => row[1] === modelo && row[2] === color && row[5] === 'disponible');
	if (available.length === 0) return false;

	const chosen = available.find(({ row }) => row[3] === consumingIp) ?? available[0];

	const data = [
		{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.ESTADO}${chosen.rowNumber}`, values: [['usado']] },
		{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.IP_USO}${chosen.rowNumber}`, values: [[consumingIp]] },
		{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.FECHA_USO}${chosen.rowNumber}`, values: [[todayInMexicoCity()]] },
	];

	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
	});
	if (!res.ok) throw new Error(`Failed to consume stock unit: ${await res.text()}`);

	return true;
}

/**
 * Fetches every row of "Stock de Consumibles" in the order stored -- append-only,
 * chronological, oldest first (same shape as toner.ts's findTonerReadingsByIp).
 * Most-recent-first is the display layer's job (reverse before paging).
 */
export async function findAllStockUnits(accessToken: string, sheetId: string): Promise<string[][]> {
	const range = encodeURIComponent(STOCK_RANGE);
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const [, ...rows] = data.values || [];
	return rows;
}
