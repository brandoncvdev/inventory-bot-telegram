import { quoteSheetName } from './domains';

export const STOCK_SHEET_TITLE = 'Stock de Consumibles';
const STOCK_HEADER = ['IP', 'MODELO', 'NEGRO', 'AZUL', 'ROSA', 'AMARILLO', 'ULTIMA ACTUALIZACION'];
const STOCK_RANGE = `${quoteSheetName(STOCK_SHEET_TITLE)}!A:G`;

/** Column letters -- kept local rather than a generic columnLetter(index)
 * call since this module (like toner.ts/audit.ts) is a hand-rolled, non-DomainConfig
 * tab. One row per printer (IP) now, one column per toner color -- "un item por
 * impresora", per the project owner's own words, after two earlier attempts
 * (a per-unit ledger, then a per-MODELO+COLOR pool) turned out not to be what
 * was actually wanted. MODELO-level totals (e.g. "how much negro across every
 * printer using this model") are purely informational and computed on the fly
 * by summing these rows -- never stored as their own entity. */
const COLOR_COLUMN: Record<string, string> = { negro: 'C', azul: 'D', rosa: 'E', amarillo: 'F' };
const COL = { ULTIMA_ACTUALIZACION: 'G' } as const;
const COLOR_INDEX: Record<string, number> = { negro: 2, azul: 3, rosa: 4, amarillo: 5 };

export interface StockEntry {
	ip: string;
	modelo: string;
	color: string;
	cantidad: number;
	fecha: string;
}

export interface FoundStockRow {
	rowNumber: number;
	row: string[];
}

export interface StockAvailability {
	/** The color's own cell for this IP, or 0 if the row or that cell doesn't exist. */
	total: number;
	/** True if that IP+color combination has ever been recorded (the cell is
	 * non-blank), regardless of its current count. Distinct from `total` on
	 * purpose: a caller (the toner low-stock check) needs to tell "nobody has
	 * ever configured stock of this color for this printer" (stay silent)
	 * apart from "stock was configured but is currently 0" (total=0, still
	 * worth surfacing). */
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

	const headerRange = `${quoteSheetName(STOCK_SHEET_TITLE)}!A1:G1`;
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

async function fetchStockRows(accessToken: string, sheetId: string): Promise<FoundStockRow[]> {
	const range = encodeURIComponent(STOCK_RANGE);
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const [, ...rows] = data.values || [];
	return rows.map((row, index) => ({ rowNumber: index + 2, row }));
}

function findStockRowByIp(rows: FoundStockRow[], ip: string): FoundStockRow | undefined {
	return rows.find(({ row }) => row[0] === ip);
}

/**
 * Upserts the printer's (IP) row: increments that one color's cell by
 * `entry.cantidad`, overwrites MODELO (in case it changed) and ULTIMA
 * ACTUALIZACION, when a row already exists for that IP -- or appends a new
 * row otherwise. One row per printer, one column per color; adding N units
 * of one color is one call with `cantidad: N`, never a loop.
 */
export async function addStock(accessToken: string, sheetId: string, entry: StockEntry): Promise<void> {
	await ensureStockSheet(accessToken, sheetId);

	const rows = await fetchStockRows(accessToken, sheetId);
	const existing = findStockRowByIp(rows, entry.ip);
	const colorColumn = COLOR_COLUMN[entry.color];

	if (existing) {
		const currentCantidad = Number(existing.row[COLOR_INDEX[entry.color]]) || 0;
		const data = [
			{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!B${existing.rowNumber}`, values: [[entry.modelo]] },
			{
				range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${colorColumn}${existing.rowNumber}`,
				values: [[String(currentCantidad + entry.cantidad)]],
			},
			{
				range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.ULTIMA_ACTUALIZACION}${existing.rowNumber}`,
				values: [[entry.fecha]],
			},
		];
		const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
		});
		if (!res.ok) throw new Error(`Failed to update stock row: ${await res.text()}`);
		return;
	}

	const newRow = [entry.ip, entry.modelo, '', '', '', '', entry.fecha];
	newRow[COLOR_INDEX[entry.color]] = String(entry.cantidad);
	const res = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(STOCK_RANGE)}:append?valueInputOption=USER_ENTERED`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ values: [newRow] }),
		},
	);
	if (!res.ok) throw new Error(`Failed to append stock row: ${await res.text()}`);
}

export interface StockAdjustment {
	ip: string;
	modelo: string;
	color: string;
	/** Non-zero signed integer: +N adds, -N subtracts (an inventory-error correction). */
	delta: number;
	fecha: string;
}

export interface StockAdjustmentResult {
	before: number;
	after: number;
}

/**
 * Applies a signed `delta` to one color of the printer's (IP) row -- the
 * "Ajustar stock" inventory correction, distinct from addStock (+1 receipt)
 * and consumeStock (-1 install). Re-reads the row right before writing and
 * upserts like addStock (overwrites MODELO and ULTIMA ACTUALIZACION on an
 * existing row, appends a new row when none exists). Returns false with no
 * write when the result would be negative (a negative delta against a
 * missing row included) -- stock never goes negative.
 */
export async function adjustStock(
	accessToken: string,
	sheetId: string,
	entry: StockAdjustment,
): Promise<StockAdjustmentResult | false> {
	await ensureStockSheet(accessToken, sheetId);

	const rows = await fetchStockRows(accessToken, sheetId);
	const existing = findStockRowByIp(rows, entry.ip);
	const before = existing ? Number(existing.row[COLOR_INDEX[entry.color]]) || 0 : 0;
	const after = before + entry.delta;
	if (after < 0) return false;

	if (existing) {
		const data = [
			{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!B${existing.rowNumber}`, values: [[entry.modelo]] },
			{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COLOR_COLUMN[entry.color]}${existing.rowNumber}`, values: [[String(after)]] },
			{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.ULTIMA_ACTUALIZACION}${existing.rowNumber}`, values: [[entry.fecha]] },
		];
		const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
		});
		if (!res.ok) throw new Error(`Failed to adjust stock row: ${await res.text()}`);
		return { before, after };
	}

	const newRow = [entry.ip, entry.modelo, '', '', '', '', entry.fecha];
	newRow[COLOR_INDEX[entry.color]] = String(after);
	const res = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(STOCK_RANGE)}:append?valueInputOption=USER_ENTERED`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ values: [newRow] }),
		},
	);
	if (!res.ok) throw new Error(`Failed to append adjusted stock row: ${await res.text()}`);
	return { before, after };
}

/**
 * Reports the current count for one color on one printer's row, and whether
 * that IP+color combination has ever been recorded at all -- see
 * StockAvailability's doc comment for why `hasAnyRecord` is tracked
 * separately from `total`.
 */
export async function countAvailable(accessToken: string, sheetId: string, ip: string, color: string): Promise<StockAvailability> {
	const rows = await fetchStockRows(accessToken, sheetId);
	const found = findStockRowByIp(rows, ip);
	if (!found) return { total: 0, hasAnyRecord: false };

	const cell = found.row[COLOR_INDEX[color]];
	if (cell === undefined || cell === '') return { total: 0, hasAnyRecord: false };

	return { total: Number(cell) || 0, hasAnyRecord: true };
}

export interface ColorStock {
	/** This printer's own count for the color. */
	own: number;
	/** Sum of the color across every OTHER printer whose MODELO matches (trimmed, case-insensitive). */
	compatible: number;
}

/**
 * Pure lookup over already-fetched Stock rows (see findAllStockUnits): the
 * printer's own count for `color` plus the "compatible" stock -- the same
 * color on other printers of the same MODELO, which can be moved over. A
 * blank `modelo` never matches anything as compatible.
 */
export function stockForColor(rows: string[][], ip: string, modelo: string, color: string): ColorStock {
	const index = COLOR_INDEX[color];
	const targetIp = ip.trim();
	const targetModelo = modelo.trim().toUpperCase();
	let own = 0;
	let compatible = 0;
	for (const row of rows) {
		const count = Number(row[index]) || 0;
		if ((row[0] ?? '').trim() === targetIp) own += count;
		else if (targetModelo && (row[1] ?? '').trim().toUpperCase() === targetModelo) compatible += count;
	}
	return { own, compatible };
}

/**
 * Decrements one color's cell by 1 for the printer's (IP) row and updates
 * ULTIMA ACTUALIZACION to today. Returns false (no write) when no row exists
 * for that IP, or that color's count is already <= 0 -- stock never goes
 * negative, and a no-op never writes.
 */
export async function consumeStock(accessToken: string, sheetId: string, ip: string, color: string): Promise<boolean> {
	const rows = await fetchStockRows(accessToken, sheetId);
	const found = findStockRowByIp(rows, ip);
	if (!found) return false;

	const currentCantidad = Number(found.row[COLOR_INDEX[color]]) || 0;
	if (currentCantidad <= 0) return false;

	const colorColumn = COLOR_COLUMN[color];
	const data = [
		{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${colorColumn}${found.rowNumber}`, values: [[String(currentCantidad - 1)]] },
		{
			range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.ULTIMA_ACTUALIZACION}${found.rowNumber}`,
			values: [[todayInMexicoCity()]],
		},
	];

	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
	});
	if (!res.ok) throw new Error(`Failed to consume stock: ${await res.text()}`);

	return true;
}

/**
 * Fetches every row of "Stock de Consumibles" in the order stored -- one row
 * per printer (IP) now, not one per physical unit or one per MODELO+COLOR.
 * Same "fetch everything, caller decides display order" shape as before.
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
