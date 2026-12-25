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
 * reasoning as stock.ts's COL map (this is a hand-rolled, non-DomainConfig tab).
 *
 * COLUMN REUSE (deliberate, not an oversight): limpieza/correctivo reports never
 * get their own dedicated columns -- the sheet may already exist in production with
 * these exact header strings, so no header text changes and no columns are added.
 * FECHA_LEVANTAMIENTO ("FECHA LEVANTAMIENTO") holds the proveedor's levantamiento
 * date for tinta, but semantically means "fecha de inicio" (the técnico's visit) for
 * limpieza/correctivo -- see recordInicio. FECHA_ENTREGA ("FECHA ENTREGA") holds
 * tinta's delivery date, but semantically means "fecha de cierre" for
 * limpieza/correctivo -- see recordCierre. NOTAS is currently always blank for
 * tinta; limpieza/correctivo use it to store optional cierre observaciones.
 * NUMERO_REPORTE ("# REPORTE PROVEEDOR") holds the proveedor's report number for
 * tinta, but for limpieza/correctivo it holds the hand-typed "# de reporte" asked
 * at the end of creation (see createLimpiezaReport/createCorrectivoReport) -- an
 * odd header name for that case, but it's the only unused column left. */
const COL = {
	COLOR: 'D',
	DESCRIPCION: 'E',
	ESTADO: 'F',
	FECHA_LEVANTAMIENTO: 'G',
	NUMERO_REPORTE: 'H',
	FECHA_ENTREGA: 'I',
	NOTAS: 'J',
} as const;

/**
 * TIPO is one of tinta | limpieza | correctivo in the schema. 'mantenimiento' /
 * 'reparacion' were both tried and discarded as names for the 2nd/3rd values during
 * this feature's design -- 'limpieza' covers "Limpieza G. y Mantenimiento" (routine,
 * no further detail needed) and 'correctivo' covers fault-fix visits (free-text
 * detalle, since it varies too much for a fixed catalog).
 */
export type ReporteTipo = 'tinta' | 'limpieza' | 'correctivo';

/** A tinta report's ESTADO moves through exactly these three states, in order, never
 * skipping or going backward: pendiente de pedido -> esperando entrega -> entregado. */
export type TintaEstado = 'pendiente de pedido' | 'esperando entrega' | 'entregado';

/** A limpieza/correctivo report's ESTADO moves through exactly these three states,
 * in order, never skipping or going backward: pendiente -> en proceso -> cerrado.
 * Distinct vocabulary from TintaEstado on purpose -- these two lifecycles are never
 * mixed, but they do share the same underlying ESTADO column (see COL's doc comment
 * on column reuse) and the same 'reporte' FlowState kind in index.ts. */
export type VisitaEstado = 'pendiente' | 'en proceso' | 'cerrado';

/** Either lifecycle's ESTADO vocabulary -- used where a function must accept either
 * (e.g. requireReporteState, shared by both lifecycles' record* functions). */
type ReporteEstado = TintaEstado | VisitaEstado;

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
	/** Optional # de reporte captured at creation (Reportes → Crear → Tinta); written
	 * into # REPORTE PROVEEDOR. Never changes ESTADO -- the report still starts at
	 * 'pendiente de pedido'. Absent/blank leaves the column empty, as before. */
	numeroReporte?: string;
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
 * Ensures the sheet exists, then appends one already-fully-built report row and
 * parses back its identity. Shared by createTintaReport/createLimpiezaReport/
 * createCorrectivoReport -- each just builds a different `row` shape and defers
 * the actual sheet-existence + append + rowNumber-parsing mechanics here.
 */
async function appendReporteRow(accessToken: string, sheetId: string, row: string[]): Promise<FoundReporteRow> {
	await ensureReportesSheet(accessToken, sheetId);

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
	if (!res.ok) throw new Error(`Failed to append report: ${await res.text()}`);

	const data = (await res.json()) as { updates?: { updatedRange?: string } };
	const rowNumber = parseAppendedRowNumber(data.updates?.updatedRange ?? '');

	return { rowNumber, row };
}

/**
 * Appends one tinta report row: FECHA=today, TIPO=tinta, ESTADO='pendiente de pedido',
 * the rest of the levantamiento/entrega columns blank. Returns the created row's
 * identity so the caller can drive it through recordLevantamiento/recordEntrega later.
 */
export async function createTintaReport(accessToken: string, sheetId: string, entry: CreateTintaReportEntry): Promise<FoundReporteRow> {
	const descripcion = `${entry.descripcion} (Modelo: ${entry.modelo})`;
	const row = [
		todayInMexicoCity(),
		entry.ip,
		'tinta',
		entry.color,
		descripcion,
		'pendiente de pedido',
		'',
		entry.numeroReporte ?? '',
		'',
		'',
	];
	return appendReporteRow(accessToken, sheetId, row);
}

export interface CreateLimpiezaReportEntry {
	ip: string;
	/** The # de reporte, typed by hand at the end of creation (there's no external
	 * system generating it) -- written into # REPORTE PROVEEDOR (see COL's doc
	 * comment on why that reused, oddly-named-for-this-case column is the only
	 * unused one left). Optional at creation: '' (the user tapped Omitir) leaves
	 * the column blank so it can be added later (recordNumeroReporte). */
	numeroReporte: string;
}

/**
 * Appends one "Limpieza G. y Mantenimiento" report row: FECHA=today, TIPO=limpieza,
 * DESCRIPCION='Limpieza G. y Mantenimiento' (fixed, there's no further detail to
 * capture -- a single button tap plus the # de reporte), ESTADO='pendiente'. COLOR
 * stays blank -- it's a tinta-only concept.
 */
export async function createLimpiezaReport(
	accessToken: string,
	sheetId: string,
	entry: CreateLimpiezaReportEntry,
): Promise<FoundReporteRow> {
	const row = [todayInMexicoCity(), entry.ip, 'limpieza', '', 'Limpieza G. y Mantenimiento', 'pendiente', '', entry.numeroReporte, '', ''];
	return appendReporteRow(accessToken, sheetId, row);
}

export interface CreateCorrectivoReportEntry {
	ip: string;
	/** Free-text detail of what will be checked/repaired (e.g. "ADF presenta
	 * fallas") -- varies too much to be a catalog, so it's typed rather than picked. */
	detalle: string;
	/** Same hand-typed # de reporte as CreateLimpiezaReportEntry -- see its doc
	 * comment for why it's stored in # REPORTE PROVEEDOR. */
	numeroReporte: string;
}

/**
 * Appends one "Correctivo" report row: FECHA=today, TIPO=correctivo,
 * DESCRIPCION=the given free-text detalle, ESTADO='pendiente'. Same COLOR
 * blanking as createLimpiezaReport.
 */
export async function createCorrectivoReport(
	accessToken: string,
	sheetId: string,
	entry: CreateCorrectivoReportEntry,
): Promise<FoundReporteRow> {
	const row = [todayInMexicoCity(), entry.ip, 'correctivo', '', entry.detalle, 'pendiente', '', entry.numeroReporte, '', ''];
	return appendReporteRow(accessToken, sheetId, row);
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

/** TIPO-aware "is this report closed?" check: tinta's terminal ESTADO is
 * 'entregado', limpieza/correctivo's is 'cerrado' -- two different ESTADO
 * vocabularies (TintaEstado vs VisitaEstado) sharing one ESTADO column.
 * Trimmed and case-insensitive, since the sheet is also edited by hand (a
 * typed "Entregado " is just as concluded -- same tolerance as Listar's filters). */
export function isReporteClosed(_tipo: string | undefined, estado: string | undefined): boolean {
	// Either terminal word concludes a report of any TIPO (S5: "si esta cerrado o
	// entregado ya no se puede editar") -- the sheet is also edited by hand, so a
	// tinta row typed as "cerrado" must not become editable again.
	const e = (estado ?? '').trim().toLowerCase();
	return e === 'entregado' || e === 'cerrado';
}

/**
 * All reports for `ip` still open at any stage, regardless of TIPO -- the
 * TIPO-agnostic generalization of findOpenTintaReportsByIp (kept as-is above for
 * its existing tinta-only callers), driving index.ts's shared "Actualizar reporte"
 * entry point so the pick-list / single-match resolution works across tinta,
 * limpieza, and correctivo reports alike. Multiple can legitimately coexist for
 * one IP (any mix of TIPOs) -- the caller disambiguates when there's more than one.
 */
export async function findOpenReportsByIp(accessToken: string, sheetId: string, ip: string): Promise<FoundReporteRow[]> {
	const rows = await fetchReporteRows(accessToken, sheetId);
	return rows.filter(({ row }) => row[1] === ip && !isReporteClosed(row[2], row[5]));
}

async function requireReporteState(accessToken: string, sheetId: string, rowNumber: number, expected: ReporteEstado): Promise<void> {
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
 * Adds the # de reporte later, to a report created without one: writes ONLY
 * # REPORTE PROVEEDOR (column H) -- never ESTADO or any fecha. Re-reads the row
 * first and refuses (returns false, writes nothing) unless it exists, is still
 * open (isReporteClosed false) and its column H is still blank, so a number
 * added meanwhile is never overwritten. Same "refuse rather than throw" shape as
 * stock.ts's adjustStock, so the caller can tell the user nothing changed.
 */
export async function recordNumeroReporte(accessToken: string, sheetId: string, rowNumber: number, numeroReporte: string): Promise<boolean> {
	const rows = await fetchReporteRows(accessToken, sheetId);
	const found = rows.find((r) => r.rowNumber === rowNumber);
	if (!found) return false;
	const [, , tipo, , , estado, , currentNumero] = found.row;
	if (isReporteClosed(tipo, estado) || (currentNumero ?? '').trim() !== '') return false;

	await writeReporteCells(accessToken, sheetId, rowNumber, [{ column: COL.NUMERO_REPORTE, value: numeroReporte }]);
	return true;
}

/** Fields "Editar reporte" may change -- never ESTADO, any fecha or the # de reporte. */
export type ReporteCampoEditable = 'color' | 'descripcion' | 'notas';

const CAMPO_COLUMN: Record<ReporteCampoEditable, { column: string; index: number }> = {
	color: { column: COL.COLOR, index: 3 },
	descripcion: { column: COL.DESCRIPCION, index: 4 },
	notas: { column: COL.NOTAS, index: 9 },
};

/**
 * "Editar reporte": writes ONLY the given field's column (COLOR D, DESCRIPCION E
 * or NOTAS J). Re-reads the row first and refuses (returns null, writes nothing)
 * unless it exists and is still open (isReporteClosed false); COLOR is also
 * refused for non-tinta reports (a tinta-only concept). Returns the value it
 * replaced, for the caller's audit line.
 */
export async function updateReporteCampo(
	accessToken: string,
	sheetId: string,
	rowNumber: number,
	campo: ReporteCampoEditable,
	value: string,
): Promise<{ anterior: string } | null> {
	const rows = await fetchReporteRows(accessToken, sheetId);
	const found = rows.find((r) => r.rowNumber === rowNumber);
	if (!found) return null;
	const tipo = found.row[2];
	if (isReporteClosed(tipo, found.row[5])) return null;
	if (campo === 'color' && (tipo ?? '').trim().toLowerCase() !== 'tinta') return null;

	const { column, index } = CAMPO_COLUMN[campo];
	const anterior = found.row[index] ?? '';
	await writeReporteCells(accessToken, sheetId, rowNumber, [{ column, value }]);
	return { anterior };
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
 * Records the fecha de inicio (visita del técnico) for a limpieza/correctivo
 * report and advances ESTADO to 'en proceso'. Writes into FECHA_LEVANTAMIENTO --
 * see COL's doc comment on why that reused column semantically means "fecha de
 * inicio" here, not levantamiento. Same re-validation defense-in-depth as
 * recordLevantamiento/recordEntrega: only valid when the row is currently
 * 'pendiente' -- throws without writing anything otherwise.
 */
export async function recordInicio(accessToken: string, sheetId: string, rowNumber: number, entry: { fecha: string }): Promise<void> {
	await requireReporteState(accessToken, sheetId, rowNumber, 'pendiente');

	await writeReporteCells(accessToken, sheetId, rowNumber, [
		{ column: COL.FECHA_LEVANTAMIENTO, value: entry.fecha },
		{ column: COL.ESTADO, value: 'en proceso' },
	]);
}

/**
 * Records the fecha de cierre (and optional observaciones) for a limpieza/
 * correctivo report and advances ESTADO to 'cerrado' (terminal). Writes into
 * FECHA_ENTREGA -- see COL's doc comment on why that reused column semantically
 * means "fecha de cierre" here, not entrega. Observaciones, when given, go into
 * the NOTAS column (also reused -- see COL) and are simply omitted from the write
 * when absent, rather than writing an empty string over whatever (nothing, in
 * practice) is already there. Same re-validation defense-in-depth as
 * recordLevantamiento/recordEntrega: only valid when the row is currently
 * 'en proceso' -- throws without writing anything otherwise.
 */
export async function recordCierre(
	accessToken: string,
	sheetId: string,
	rowNumber: number,
	entry: { fecha: string; observaciones?: string },
): Promise<void> {
	await requireReporteState(accessToken, sheetId, rowNumber, 'en proceso');

	const updates: { column: string; value: string }[] = [
		{ column: COL.FECHA_ENTREGA, value: entry.fecha },
		{ column: COL.ESTADO, value: 'cerrado' },
	];
	if (entry.observaciones) updates.push({ column: COL.NOTAS, value: entry.observaciones });

	await writeReporteCells(accessToken, sheetId, rowNumber, updates);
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
