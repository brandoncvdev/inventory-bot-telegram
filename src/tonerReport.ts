import { DOMAINS } from './domains';

const TIPO_INDEX = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
const MODELO_INDEX = DOMAINS.impresora.fields.findIndex((f) => f.id === 'modelo');
const UBICACION_INDEX = DOMAINS.impresora.fields.findIndex((f) => f.id === 'ubicacion');
const NO_CONTROL_INDEX = DOMAINS.impresora.fields.findIndex((f) => f.id === 'no-control');

/** Same "unset/anything but COLOR = B/N" fallback used throughout the toner
 * feature (the TIPO seed may not have reached every printer yet). */
function printerTipo(row: string[]): 'B/N' | 'COLOR' {
	return (row[TIPO_INDEX] ?? '').trim().toUpperCase() === 'COLOR' ? 'COLOR' : 'B/N';
}

export interface LatestReading {
	fecha: string;
	negro: string;
	azul?: string;
	rosa?: string;
	amarillo?: string;
}

/**
 * Reduces the "Lecturas de Tóner" row set down to the single most recent
 * reading per IP, chosen by FECHA (YYYY-MM-DD, so a plain string compare
 * orders it) rather than by row position: the sheet is NOT reliably
 * chronological (backdated seed rows appended after live ones, Sheets'
 * append landing before a blank-row gap, manual sorting). On the same FECHA
 * the row further down wins. IPs are trimmed so a stray space in the cell
 * doesn't split one printer's readings in two.
 */
export function latestReadingByIp(allReadings: string[][]): Map<string, LatestReading> {
	const byIp = new Map<string, LatestReading>();
	for (const row of allReadings) {
		const [rawFecha, rawIp, negro, azul, rosa, amarillo] = row;
		const ip = (rawIp ?? '').trim();
		if (!ip) continue;
		const fecha = (rawFecha ?? '').trim();
		const current = byIp.get(ip);
		if (current && fecha < current.fecha) continue;
		byIp.set(ip, { fecha, negro, azul: azul || undefined, rosa: rosa || undefined, amarillo: amarillo || undefined });
	}
	return byIp;
}

export interface PrinterStock {
	negro: number;
	azul: number;
	rosa: number;
	amarillo: number;
}

/**
 * Builds an IP -> per-color stock map directly from "Stock de Consumibles"
 * -- one row per printer now (see stock.ts's module doc comment), so each
 * printer's own counts are a direct lookup, no cross-printer aggregation
 * needed at all. Computed once here for every printer the report needs,
 * instead of once per printer/channel (which would mean a separate
 * fetchRows per printer -- see index.ts's handleTonerInformePrompt).
 * Defensive against two rows somehow sharing the same IP (shouldn't happen
 * with addStock's upsert, but never throw): last one wins.
 */
export function stockByIp(allStockUnits: string[][]): Map<string, PrinterStock> {
	const byIp = new Map<string, PrinterStock>();
	for (const row of allStockUnits) {
		const [ip, , negro, azul, rosa, amarillo] = row;
		if (!ip) continue;
		byIp.set(ip, { negro: Number(negro) || 0, azul: Number(azul) || 0, rosa: Number(rosa) || 0, amarillo: Number(amarillo) || 0 });
	}
	return byIp;
}

/** Sort key for a toner level: lower = more urgent. Numeric values compare
 * directly; the qualitative "bajo" some B/N units report (no percentage
 * available) sorts as the single most urgent value of all (0), "bien" as
 * the least urgent (101, above any real percentage). No reading for that
 * channel at all sorts last. */
function levelSortValue(raw: string | undefined): number {
	if (!raw) return Number.POSITIVE_INFINITY;
	if (raw === 'bajo') return 0;
	if (raw === 'bien') return 101;
	const n = Number(raw);
	return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

function levelDisplay(raw: string | undefined): string {
	if (!raw) return '(sin dato)';
	if (raw === 'bajo' || raw === 'bien') return raw;
	return `${raw}%`;
}

function csvEscape(value: string): string {
	return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function csvRow(values: string[]): string {
	return values.map(csvEscape).join(',');
}

interface PrinterInfo {
	ip: string;
	ubicacion: string;
	modelo: string;
	noControl: string;
	tipo: 'B/N' | 'COLOR';
}

/**
 * Builds the full "Informe de tóner" CSV: printers with at least one
 * reading are split into two sections (Blanco y Negro, then Color), each
 * sorted ascending by toner urgency -- lowest/most urgent level first, so
 * whoever needs restocking soonest is always at the top. Color printers
 * sort by their single worst channel (the one that would actually block
 * printing first). A third section lists printers with NO reading at all --
 * arguably the most urgent gap of all (no visibility, not just low toner),
 * sorted by IP for stability. Returns plain text (no BOM/encoding here) --
 * telegram.ts's sendDocument takes care of encoding this as UTF-16LE+BOM,
 * the shape Excel/Numbers reliably auto-detect for accented headers
 * (Ubicación, etc.) regardless of platform/version.
 */
export function buildTonerReportCsv(
	impresoraRows: string[][],
	readings: Map<string, LatestReading>,
	stock: Map<string, PrinterStock>,
): string {
	const printers: PrinterInfo[] = impresoraRows.map((row) => ({
		ip: (row[0] ?? '').trim(),
		ubicacion: row[UBICACION_INDEX] ?? '',
		modelo: row[MODELO_INDEX] ?? '',
		noControl: row[NO_CONTROL_INDEX] ?? '',
		tipo: printerTipo(row),
	}));

	// Each printer's own row now (see stock.ts) -- a direct per-IP lookup,
	// no cross-printer aggregation needed.
	const stockFor = (ip: string, color: keyof PrinterStock) => stock.get(ip)?.[color] ?? 0;

	const withReading = printers.filter((p) => readings.has(p.ip));
	const withoutReading = printers.filter((p) => !readings.has(p.ip));

	const bn = withReading
		.filter((p) => p.tipo === 'B/N')
		.sort((a, b) => levelSortValue(readings.get(a.ip)!.negro) - levelSortValue(readings.get(b.ip)!.negro));

	const colorPrinters = withReading
		.filter((p) => p.tipo === 'COLOR')
		.sort((a, b) => {
			const ra = readings.get(a.ip)!;
			const rb = readings.get(b.ip)!;
			const worst = (r: LatestReading) =>
				Math.min(levelSortValue(r.negro), levelSortValue(r.azul), levelSortValue(r.rosa), levelSortValue(r.amarillo));
			return worst(ra) - worst(rb);
		});

	const sinLecturas = [...withoutReading].sort((a, b) => a.ip.localeCompare(b.ip));

	const lines: string[] = [];
	lines.push(csvRow(['Informe de tóner', new Date().toISOString().slice(0, 10)]));
	lines.push('');

	lines.push(csvRow(['IMPRESORAS BLANCO Y NEGRO']));
	lines.push(csvRow(['IP', 'Ubicación', 'Modelo', '# Control', 'Negro', 'Stock Negro', 'Fecha lectura']));
	for (const p of bn) {
		const r = readings.get(p.ip)!;
		lines.push(csvRow([p.ip, p.ubicacion, p.modelo, p.noControl, levelDisplay(r.negro), String(stockFor(p.ip, 'negro')), r.fecha]));
	}
	lines.push('');

	lines.push(csvRow(['IMPRESORAS A COLOR']));
	lines.push(
		csvRow([
			'IP',
			'Ubicación',
			'Modelo',
			'# Control',
			'Negro',
			'Stock Negro',
			'Azul',
			'Stock Azul',
			'Rosa',
			'Stock Rosa',
			'Amarillo',
			'Stock Amarillo',
			'Fecha lectura',
		]),
	);
	for (const p of colorPrinters) {
		const r = readings.get(p.ip)!;
		lines.push(
			csvRow([
				p.ip,
				p.ubicacion,
				p.modelo,
				p.noControl,
				levelDisplay(r.negro),
				String(stockFor(p.ip, 'negro')),
				levelDisplay(r.azul),
				String(stockFor(p.ip, 'azul')),
				levelDisplay(r.rosa),
				String(stockFor(p.ip, 'rosa')),
				levelDisplay(r.amarillo),
				String(stockFor(p.ip, 'amarillo')),
				r.fecha,
			]),
		);
	}
	lines.push('');

	lines.push(csvRow(['SIN LECTURAS REGISTRADAS']));
	lines.push(csvRow(['IP', 'Ubicación', 'Modelo', '# Control', 'Tipo']));
	for (const p of sinLecturas) {
		lines.push(csvRow([p.ip, p.ubicacion, p.modelo, p.noControl, p.tipo]));
	}

	return lines.join('\n');
}
