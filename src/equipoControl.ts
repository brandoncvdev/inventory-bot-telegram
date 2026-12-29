/** One área an equipo can belong to: the No. Control prefix, its full name
 * (the DIRECCION fallback when no existing row of that prefix has one), and a
 * short label for the inline picker button. */
export interface EquipoArea {
	prefix: string;
	name: string;
	short: string;
}

// Demo áreas for Equipos Crear's picker, used only when the spreadsheet has
// no "Áreas" tab (see areas.ts) -- each deployment lists its real áreas there.
// The prefix is what gets stored in FlowState and stamped into the No.
// Control (`${prefix}-${NNN}`); VIS is for visitors' equipos.
export const EQUIPO_AREAS: readonly EquipoArea[] = [
	{ prefix: 'DA', name: 'Dirección Administrativa', short: 'Administrativa' },
	{ prefix: 'DG', name: 'Dirección General', short: 'General' },
	{ prefix: 'DJ', name: 'Dirección Jurídico', short: 'Jurídico' },
	{ prefix: 'DPL', name: 'Dirección de Planeación', short: 'Planeación' },
	{ prefix: 'DOPS', name: 'Dirección de Operaciones y Soporte', short: 'Operaciones y Soporte' },
	{ prefix: 'DPF', name: 'Dirección de Presupuesto y Finanzas', short: 'Presupuesto y Finanzas' },
	{ prefix: 'DTIC', name: 'Dirección de Tecnologías de la Información', short: 'Tecnologías de la Información' },
	{ prefix: 'VIS', name: 'Visitante', short: 'Visitante' },
];

export function findEquipoArea(prefix: string, areas: readonly EquipoArea[] = EQUIPO_AREAS): EquipoArea | undefined {
	return areas.find((area) => area.prefix === prefix);
}

/** The numeric part of a No. Control belonging to `prefix`, or null when it
 * isn't one. Exact `^PREFIX-(\d+)$` (trimmed, case-insensitive), so 'DP'
 * never claims 'DPF-…'/'DPL-…' and stray suffixes don't count. Prefixes are
 * plain letters, so no regex escaping is needed. */
function controlNumberOf(prefix: string, noControl: string): number | null {
	const match = new RegExp(`^${prefix}-(\\d+)$`, 'i').exec(noControl.trim());
	return match ? Number(match[1]) : null;
}

/** The next free No. Control for `prefix`: MAX existing number + 1 (never the
 * row count -- a deleted row would otherwise make the next one collide),
 * zero-padded to 3 digits; numbers past 999 simply grow. */
export function nextNoControl(prefix: string, noControls: string[]): string {
	let max = 0;
	for (const value of noControls) {
		const n = controlNumberOf(prefix, value);
		if (n !== null && n > max) max = n;
	}
	return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

/** The DIRECCION to write for a new equipo of `area`: whatever the sheet
 * already calls that área -- the most frequent non-blank (trimmed) DIRECCION
 * among rows whose No. Control has its prefix, ties going to the first one
 * seen -- so new rows group with existing ones in Listar's Dirección picker.
 * Falls back to the área's full name when there's nothing to learn from. */
export function pickDireccion(area: EquipoArea, rows: Array<{ noControl: string; direccion: string }>): string {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const direccion = row.direccion.trim();
		if (!direccion || controlNumberOf(area.prefix, row.noControl) === null) continue;
		counts.set(direccion, (counts.get(direccion) ?? 0) + 1);
	}

	// Map preserves insertion order and only a strictly greater count replaces
	// the best so far, so a tie keeps the first-encountered value.
	let best: string | null = null;
	let bestCount = 0;
	for (const [direccion, count] of counts) {
		if (count > bestCount) {
			best = direccion;
			bestCount = count;
		}
	}
	return best ?? area.name;
}
