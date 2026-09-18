import { quoteSheetName } from './domains';

export const STOCK_SHEET_TITLE = 'Stock de Consumibles';
const STOCK_HEADER = ['MODELO', 'COLOR', 'CANTIDAD', 'ULTIMA ACTUALIZACION'];
const STOCK_RANGE = `${quoteSheetName(STOCK_SHEET_TITLE)}!A:D`;

/** Column letters -- kept local rather than a generic columnLetter(index)
 * call since this module (like toner.ts/audit.ts) is a hand-rolled, non-DomainConfig
 * tab and only ever touches these two columns by name. */
const COL = { CANTIDAD: 'C', ULTIMA_ACTUALIZACION: 'D' } as const;

export interface StockEntry {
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
	/** CANTIDAD of the row matching modelo+color, or 0 if no such row exists. */
	total: number;
	/** True if a row for modelo+color exists at all, regardless of its current
	 * CANTIDAD. Distinct from `total` on purpose: a caller (the toner low-stock
	 * check) needs to tell "nobody has ever configured stock for this
	 * model+color" (stay silent) apart from "stock was configured but is
	 * currently 0" (total=0, still worth surfacing). */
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

	const headerRange = `${quoteSheetName(STOCK_SHEET_TITLE)}!A1:D1`;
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

function findStockRow(rows: FoundStockRow[], modelo: string, color: string): FoundStockRow | undefined {
	return rows.find(({ row }) => row[0] === modelo && row[1] === color);
}

/**
 * Upserts the (MODELO, COLOR) row: increments CANTIDAD by `entry.cantidad` and
 * overwrites ULTIMA ACTUALIZACION when a row already exists for that exact
 * combination, or appends a new row otherwise. Stock is a running count per
 * MODELO+COLOR now, not a per-unit ledger -- adding N units is one call with
 * `cantidad: N`, never a loop.
 */
export async function addStock(accessToken: string, sheetId: string, entry: StockEntry): Promise<void> {
	await ensureStockSheet(accessToken, sheetId);

	const rows = await fetchStockRows(accessToken, sheetId);
	const existing = findStockRow(rows, entry.modelo, entry.color);

	if (existing) {
		const currentCantidad = Number(existing.row[2]) || 0;
		const data = [
			{
				range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.CANTIDAD}${existing.rowNumber}`,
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

	const row = [entry.modelo, entry.color, String(entry.cantidad), entry.fecha];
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
	if (!res.ok) throw new Error(`Failed to append stock row: ${await res.text()}`);
}

/**
 * Reports the current CANTIDAD for a MODELO+COLOR combination, and whether a
 * row exists for it at all -- see StockAvailability's doc comment for why
 * `hasAnyRecord` is tracked separately from `total`.
 */
export async function countAvailable(accessToken: string, sheetId: string, modelo: string, color: string): Promise<StockAvailability> {
	const rows = await fetchStockRows(accessToken, sheetId);
	const found = findStockRow(rows, modelo, color);
	if (!found) return { total: 0, hasAnyRecord: false };

	return { total: Number(found.row[2]) || 0, hasAnyRecord: true };
}

/**
 * Decrements CANTIDAD by 1 for the MODELO+COLOR row and updates ULTIMA
 * ACTUALIZACION to today. Returns false (no write) when no row exists for
 * that combination, or its CANTIDAD is already <= 0 -- stock never goes
 * negative, and a no-op never writes.
 */
export async function consumeStock(accessToken: string, sheetId: string, modelo: string, color: string): Promise<boolean> {
	const rows = await fetchStockRows(accessToken, sheetId);
	const found = findStockRow(rows, modelo, color);
	if (!found) return false;

	const currentCantidad = Number(found.row[2]) || 0;
	if (currentCantidad <= 0) return false;

	const data = [
		{ range: `${quoteSheetName(STOCK_SHEET_TITLE)}!${COL.CANTIDAD}${found.rowNumber}`, values: [[String(currentCantidad - 1)]] },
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
 * per MODELO+COLOR combination now, not one per physical unit. Same "fetch
 * everything, caller decides display order" shape as before.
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

// --- TEMPORARY migration: /admin_migrate_stock_por_modelo (index.ts) -------
// Moves the live "Stock de Consumibles" tab from the old per-physical-unit
// ledger (FECHA RECEPCION, MODELO, COLOR, IP ORIGEN, # REPORTE PROVEEDOR,
// ESTADO, IP USO, FECHA USO) to the new per-MODELO+COLOR snapshot (MODELO,
// COLOR, CANTIDAD, ULTIMA ACTUALIZACION). Remove this section (and the
// index.ts command that calls it) once the production sheet has been
// migrated and confirmed.

const OLD_STOCK_HEADER = ['FECHA RECEPCION', 'MODELO', 'COLOR', 'IP ORIGEN', '# REPORTE PROVEEDOR', 'ESTADO', 'IP USO', 'FECHA USO'];

export interface StockMigrationGroup {
	modelo: string;
	color: string;
	cantidad: number;
	ultimaActualizacion: string;
}

export type StockMigrationResult =
	| { status: 'already-migrated' }
	| { status: 'migrated'; groups: StockMigrationGroup[] }
	| { status: 'unrecognized-header'; header: string[] };

function arraysEqual(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * TEMPORARY, admin-gated one-time data migration (see /admin_migrate_stock_por_modelo
 * in index.ts). Reads the live tab's raw values with no assumption about
 * which schema is currently there, decides which shape it sees, and only then
 * (never before validating the header) clears and rewrites the tab. Safe to
 * call more than once: a tab already in the new shape is a no-op read, and an
 * unrecognized header makes no change at all.
 */
export async function migrateStockPorModeloColor(accessToken: string, sheetId: string): Promise<StockMigrationResult> {
	const range = encodeURIComponent(quoteSheetName(STOCK_SHEET_TITLE));
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const values = data.values ?? [];
	const [header = [], ...rows] = values;

	if (arraysEqual(header, STOCK_HEADER)) {
		return { status: 'already-migrated' };
	}
	if (!arraysEqual(header, OLD_STOCK_HEADER)) {
		return { status: 'unrecognized-header', header };
	}

	// Compute the full result in memory first -- no write happens until every
	// group and its CANTIDAD/ULTIMA ACTUALIZACION is known, so a mistake here
	// never becomes a partial write.
	const groups = new Map<string, StockMigrationGroup>();
	for (const row of rows) {
		const [fechaRecepcion, modelo, color, , , estado] = row;
		if (!modelo && !color) continue; // trailing blank row, if any

		const key = `${modelo}|${color}`;
		const group = groups.get(key) ?? { modelo, color, cantidad: 0, ultimaActualizacion: '' };
		if (estado === 'disponible') group.cantidad += 1;
		if (fechaRecepcion && fechaRecepcion > group.ultimaActualizacion) group.ultimaActualizacion = fechaRecepcion;
		groups.set(key, group);
	}

	const today = todayInMexicoCity();
	const result = [...groups.values()].map((group) => ({
		...group,
		ultimaActualizacion: group.ultimaActualizacion || today,
	}));

	const clearRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}:clear`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (!clearRes.ok) throw new Error(`Failed to clear "${STOCK_SHEET_TITLE}" before migrating: ${await clearRes.text()}`);

	const writeRange = `${quoteSheetName(STOCK_SHEET_TITLE)}!A1`;
	const writeRes = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(writeRange)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				range: writeRange,
				values: [STOCK_HEADER, ...result.map((g) => [g.modelo, g.color, String(g.cantidad), g.ultimaActualizacion])],
			}),
		},
	);
	if (!writeRes.ok) throw new Error(`Failed to write migrated "${STOCK_SHEET_TITLE}" rows: ${await writeRes.text()}`);

	return { status: 'migrated', groups: result };
}
