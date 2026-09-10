import { quoteSheetName } from './domains';

export const REPORTES_SHEET_TITLE = 'Reportes';
const REPORTES_HEADER = [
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
const REPORTES_RANGE = `${quoteSheetName(REPORTES_SHEET_TITLE)}!A:J`;

/** Column letters -- kept local rather than a generic columnLetter(index) call, same
 * reasoning as stock.ts's COL map (this is a hand-rolled, non-DomainConfig tab). */
const COL = {
	ESTADO: 'F',
	FECHA_LEVANTAMIENTO: 'G',
	NUMERO_REPORTE: 'H',
	FECHA_ENTREGA: 'I',
} as const;

/**
 * TIPO is one of mantenimiento | reparacion | tinta in the schema, but only the tinta
 * lifecycle is implemented in this module -- mantenimiento/reparacion are reserved
 * column-compatible space for a future change.
 */
export type ReporteTipo = 'mantenimiento' | 'reparacion' | 'tinta';

/** A tinta report's ESTADO moves through exactly these three states, in order, never
 * skipping or going backward: pendiente de pedido -> esperando entrega -> entregado. */
export type TintaEstado = 'pendiente de pedido' | 'esperando entrega' | 'entregado';

export interface CreateTintaReportEntry {
	ip: string;
	/**
	 * The schema has no dedicated MODELO column (COLOR is the only structured field
	 * besides IP/TIPO/ESTADO) -- rather than silently dropping it, createTintaReport
	 * folds it into DESCRIPCION so it's still visible on the row.
	 */
	modelo: string;
	color: string;
	descripcion: string;
}

export interface FoundReporteRow {
	rowNumber: number;
	row: string[];
}

/** "YYYY-MM-DD" in America/Mexico_City -- see stock.ts's/toner.ts's copy of this same
 * small helper for why it isn't shared via import. */
function todayInMexicoCity(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
}

/**
 * Confirms the "Reportes" tab exists, creating it (structure, not just a header cell)
 * if it doesn't. Idempotent and cheap to call before every create -- same shape as
 * audit.ts's ensureAuditSheet / toner.ts's ensureTonerSheet / stock.ts's ensureStockSheet.
 */
export async function ensureReportesSheet(accessToken: string, sheetId: string): Promise<void> {
	const fields = encodeURIComponent('sheets.properties(sheetId,title)');
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=${fields}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { sheets?: { properties: { sheetId: number; title: string } }[] };
	const exists = data.sheets?.some((sheet) => sheet.properties.title === REPORTES_SHEET_TITLE);
	if (exists) return;

	const batchRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ requests: [{ addSheet: { properties: { title: REPORTES_SHEET_TITLE } } }] }),
	});
	if (!batchRes.ok) throw new Error(`Failed to create "${REPORTES_SHEET_TITLE}" sheet: ${await batchRes.text()}`);

	const headerRange = `${quoteSheetName(REPORTES_SHEET_TITLE)}!A1:J1`;
	const valuesRes = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(headerRange)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ range: headerRange, values: [REPORTES_HEADER] }),
		},
	);
	if (!valuesRes.ok) throw new Error(`Failed to write "${REPORTES_SHEET_TITLE}" header: ${await valuesRes.text()}`);
}

/** Extracts the 1-indexed row number a values:append call actually wrote to, from its
 * response's `updates.updatedRange` (e.g. "'Reportes'!A7:J7" -> 7). Parsing the real
 * write location (rather than assuming rows.length+2 from a separate read) avoids a
 * read-then-append race. */
function parseAppendedRowNumber(updatedRange: string): number {
	const match = updatedRange.match(/![A-Z]+(\d+):/);
	if (!match) throw new Error(`Could not parse row number from updatedRange "${updatedRange}"`);
	return Number(match[1]);
}

/**
 * Appends one tinta report row: FECHA=today, TIPO=tinta, ESTADO='pendiente de pedido',
 * the rest of the levantamiento/entrega columns blank. Returns the created row's
 * identity so the caller can drive it through recordLevantamiento/recordEntrega later.
 */
export async function createTintaReport(accessToken: string, sheetId: string, entry: CreateTintaReportEntry): Promise<FoundReporteRow> {
	await ensureReportesSheet(accessToken, sheetId);

	const descripcion = `${entry.descripcion} (Modelo: ${entry.modelo})`;
	const row = [todayInMexicoCity(), entry.ip, 'tinta', entry.color, descripcion, 'pendiente de pedido', '', '', '', ''];

	const res = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(REPORTES_RANGE)}:append?valueInputOption=USER_ENTERED`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ values: [row] }),
		},
	);
	if (!res.ok) throw new Error(`Failed to append tinta report: ${await res.text()}`);

	const data = (await res.json()) as { updates?: { updatedRange?: string } };
	const rowNumber = parseAppendedRowNumber(data.updates?.updatedRange ?? '');

	return { rowNumber, row };
}

async function fetchReporteRows(accessToken: string, sheetId: string): Promise<FoundReporteRow[]> {
	const range = encodeURIComponent(REPORTES_RANGE);
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const [, ...rows] = data.values || [];
	return rows.map((row, index) => ({ rowNumber: index + 2, row }));
}

/** Reads back a single report row by its rowNumber -- used by the entrega step to
 * recover the # REPORTE PROVEEDOR written during the earlier levantamiento step
 * (not carried in FlowState, since that's a separate flow session). */
export async function getReporteRow(accessToken: string, sheetId: string, rowNumber: number): Promise<FoundReporteRow | undefined> {
	const rows = await fetchReporteRows(accessToken, sheetId);
	return rows.find((r) => r.rowNumber === rowNumber);
}

/**
 * All tinta reports for `ip` still open at any stage (ESTADO !== 'entregado').
 * Multiple can legitimately coexist (a color printer low on two colors at once) --
 * the caller disambiguates when there's more than one.
 */
export async function findOpenTintaReportsByIp(accessToken: string, sheetId: string, ip: string): Promise<FoundReporteRow[]> {
	const rows = await fetchReporteRows(accessToken, sheetId);
	return rows.filter(({ row }) => row[2] === 'tinta' && row[1] === ip && row[5] !== 'entregado');
}

async function requireReporteState(accessToken: string, sheetId: string, rowNumber: number, expected: TintaEstado): Promise<void> {
	const rows = await fetchReporteRows(accessToken, sheetId);
	const found = rows.find((r) => r.rowNumber === rowNumber);
	const actual = found?.row[5];
	if (actual !== expected) {
		throw new Error(`Reportes row ${rowNumber} is not in "${expected}" state (current: "${actual ?? '(no encontrada)'}")`);
	}
}

async function writeReporteCells(
	accessToken: string,
	sheetId: string,
	rowNumber: number,
	updates: { column: string; value: string }[],
): Promise<void> {
	const data = updates.map(({ column, value }) => ({
		range: `${quoteSheetName(REPORTES_SHEET_TITLE)}!${column}${rowNumber}`,
		values: [[value]],
	}));

	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
	});
	if (!res.ok) throw new Error(`Failed to update Reportes row ${rowNumber}: ${await res.text()}`);
}

/**
 * Records levantamiento data and advances ESTADO to 'esperando entrega'. Re-validates
 * the row's current ESTADO is 'pendiente de pedido' itself (defense in depth, same
 * convention as index.ts's confirm-step role/state re-checks) rather than trusting the
 * caller already confirmed it -- throws without writing anything if it isn't.
 */
export async function recordLevantamiento(
	accessToken: string,
	sheetId: string,
	rowNumber: number,
	entry: { fecha: string; numeroReporteProveedor: string },
): Promise<void> {
	await requireReporteState(accessToken, sheetId, rowNumber, 'pendiente de pedido');

	await writeReporteCells(accessToken, sheetId, rowNumber, [
		{ column: COL.FECHA_LEVANTAMIENTO, value: entry.fecha },
		{ column: COL.NUMERO_REPORTE, value: entry.numeroReporteProveedor },
		{ column: COL.ESTADO, value: 'esperando entrega' },
	]);
}

/**
 * Records entrega data and advances ESTADO to 'entregado' (terminal). Same
 * re-validation reasoning as recordLevantamiento: only valid when the row is currently
 * 'esperando entrega'.
 */
export async function recordEntrega(accessToken: string, sheetId: string, rowNumber: number, entry: { fecha: string }): Promise<void> {
	await requireReporteState(accessToken, sheetId, rowNumber, 'esperando entrega');

	await writeReporteCells(accessToken, sheetId, rowNumber, [
		{ column: COL.FECHA_ENTREGA, value: entry.fecha },
		{ column: COL.ESTADO, value: 'entregado' },
	]);
}

/**
 * Fetches every row of "Reportes" in the order stored -- append-only, chronological,
 * oldest first (same shape as toner.ts's findTonerReadingsByIp / stock.ts's
 * findAllStockUnits). Most-recent-first is the display layer's job.
 */
export async function findAllReports(accessToken: string, sheetId: string): Promise<string[][]> {
	const range = encodeURIComponent(REPORTES_RANGE);
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const [, ...rows] = data.values || [];
	return rows;
}
