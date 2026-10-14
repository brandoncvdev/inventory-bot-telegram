export type DomainId = 'equipo' | 'servidor' | 'impresora' | 'ip-libre';

export interface FieldDef {
	id: string;
	label: string;
	sheetHeader: string;
	editable: boolean;
	/**
	 * View-only detail column: left off the Consultar card and shown only via
	 * its "Ver más" button, never offered in the Editar field picker (always
	 * paired with editable: false), and not required to match the live header
	 * for updateCells' schema check -- see sheets.ts.
	 */
	extra?: boolean;
}

export const ACTIONS = ['consultar', 'editar', 'listar', 'crear'] as const;
export type ActionId = (typeof ACTIONS)[number];

export interface DomainConfig {
	id: DomainId;
	letter: 'e' | 's' | 'i' | 'f';
	label: string;
	tab: string;
	fields: FieldDef[];
	/** Which of the ACTIONS this domain exposes at the top level (menu buttons + generated aliases). */
	actions: ActionId[];
	listLabel: (row: string[]) => string;
	autoStamp?: { fieldId: string };
	/** fieldId consultar falls back to searching (case-insensitive substring) when the exact key lookup misses. */
	searchField?: string;
	/**
	 * fieldId that identifies a row (findRowByKey, callback_data identifiers,
	 * edit/delete targeting, etc. -- see keyIndexOf/keyOf below). Historically
	 * this was always fields[0] (column A), so a lot of code used row[0] as a
	 * shorthand for "the key". That's no longer guaranteed: equipo's real
	 * sheet ("Inventario Equipos") has its key column (NO. CONTROL) last, not
	 * first. keyFieldId decouples "which field is the key" from "which column
	 * it lives in" -- always resolve it via keyIndexOf/keyOf, never assume 0.
	 */
	keyFieldId: string;
	/**
	 * When set, Listar first shows a picker of this field's distinct values
	 * (plus "Todas" / "(Sin ...)") and then the usual paginated list filtered
	 * to the chosen one -- see index.ts's buildListarPicker. Unset = Listar
	 * goes straight to the unfiltered list, as before.
	 */
	listFilterFieldId?: string;
}

export const DOMAINS: Record<DomainId, DomainConfig> = {
	equipo: {
		id: 'equipo',
		letter: 'e',
		label: 'Equipo',
		tab: 'Inventario Equipos',
		keyFieldId: 'no-control',
		fields: [
			{ id: 'usuario', label: 'Usuario', sheetHeader: 'USUARIO', editable: true },
			{ id: 'ip', label: 'IP', sheetHeader: 'IP', editable: true },
			{ id: 'mac', label: 'MAC Address', sheetHeader: 'MAC ADDRESS', editable: true },
			{ id: 'hostname', label: 'Hostname', sheetHeader: 'HOSTNAME', editable: true },
			{ id: 'direccion', label: 'Dirección', sheetHeader: 'DIRECCION', editable: true },
			{ id: 'subdireccion', label: 'Subdirección', sheetHeader: 'SUBDIRECCION', editable: true },
			{ id: 'no-control', label: 'No. Control', sheetHeader: 'NO. CONTROL', editable: false },
			// H..X: hardware/inventory detail, view-only behind the card's
			// "Ver más" (see FieldDef.extra). Order MUST match the sheet's columns
			// exactly -- field index N is column N (columnLetter/rangeOf).
			{ id: 'revisado', label: 'Revisado', sheetHeader: 'REVISADO', editable: false, extra: true },
			{ id: 'marca', label: 'Marca', sheetHeader: 'MARCA', editable: false, extra: true },
			{ id: 'modelo', label: 'Modelo', sheetHeader: 'MODELO', editable: false, extra: true },
			{ id: 'pc-laptop', label: 'PC / Laptop', sheetHeader: 'PC / LAPTOP', editable: false, extra: true },
			{ id: 'procesador', label: 'Procesador', sheetHeader: 'PROCESADOR', editable: false, extra: true },
			{ id: 'ghz', label: 'GHz', sheetHeader: 'GHz', editable: false, extra: true },
			{ id: 'ram-instalada', label: 'RAM instalada', sheetHeader: 'RAM INSTALADA', editable: false, extra: true },
			{ id: 'modulos-instalados', label: 'Módulos instalados', sheetHeader: 'MODULOS INSTALADOS', editable: false, extra: true },
			{ id: 'slots-ram', label: 'Slots RAM', sheetHeader: 'SLOTS RAM', editable: false, extra: true },
			{ id: 'ram-max', label: 'RAM máx. (GB)', sheetHeader: 'RAM MAX (GB)', editable: false, extra: true },
			{ id: 'tipo-ram', label: 'Tipo RAM', sheetHeader: 'TIPO RAM', editable: false, extra: true },
			{ id: 'tipo-disco', label: 'Tipo disco', sheetHeader: 'TIPO DISCO', editable: false, extra: true },
			{ id: 'disco', label: 'Disco (GB)', sheetHeader: 'DISCO (GB)', editable: false, extra: true },
			{
				id: 'cantidad-requerida',
				label: 'Cantidad requerida (cambio)',
				sheetHeader: 'CANTIDAD REQUERIDA (CAMBIO)',
				editable: false,
				extra: true,
			},
			{ id: 'cambio-equipo', label: 'Cambio de equipo', sheetHeader: 'CAMBIO DE EQUIPO', editable: false, extra: true },
			{ id: 'so', label: 'S.O.', sheetHeader: 'S.O', editable: false, extra: true },
			{ id: 'observaciones', label: 'Observaciones', sheetHeader: 'OBSERVACIONES', editable: false, extra: true },
		],
		// Crear here is its own guided flow (Área picker, which auto-assigns the
		// No. Control -> Usuario -> IP picked from IPs Libres), not ip-libre's
		// single-prompt Crear -- see index.ts's handleEquipoCrearPrompt.
		actions: ['consultar', 'editar', 'listar', 'crear'],
		// Usuario + IP only (no. control dropped from display): IP is what's
		// actually used to spot a device while scrolling a paginated list, and a
		// \n splits it onto its own line so it isn't lost in one dense line.
		// NOTE: unconfirmed whether Telegram inline buttons render \n as a real
		// line break vs. collapsing it -- verify live after deploy.
		listLabel: (row) => `${row[0]}\n${row[1]}`,
		searchField: 'usuario',
		listFilterFieldId: 'direccion',
	},
	servidor: {
		id: 'servidor',
		letter: 's',
		label: 'Servidor',
		tab: 'Servidores',
		keyFieldId: 'ip',
		fields: [
			{ id: 'ip', label: 'IP', sheetHeader: 'IP', editable: false },
			{ id: 'nombre', label: 'NOMBRE', sheetHeader: 'NOMBRE', editable: true },
			{ id: 'sistema', label: 'SISTEMA', sheetHeader: 'SISTEMA', editable: true },
			{ id: 'ultima-actualizacion', label: 'ULTIMA ACTUALIZACION', sheetHeader: 'ULTIMA ACTUALIZACION', editable: true },
			{ id: 'estado', label: 'ESTADO', sheetHeader: 'ESTADO', editable: true },
			{ id: 'direccion', label: 'DIRECCION', sheetHeader: 'DIRECCION', editable: true },
			{ id: 'notas', label: 'NOTAS', sheetHeader: 'NOTAS', editable: true },
		],
		actions: ['consultar', 'editar', 'listar'],
		listLabel: (row) => `${row[0]} — ${row[1]}`,
		autoStamp: { fieldId: 'ultima-actualizacion' },
	},
	impresora: {
		id: 'impresora',
		letter: 'i',
		label: 'Impresora',
		tab: 'Impresoras',
		keyFieldId: 'ip',
		fields: [
			{ id: 'ip', label: 'IP', sheetHeader: 'IP', editable: false },
			{ id: 'ubicacion', label: 'UBICACION', sheetHeader: 'UBICACION', editable: true },
			{ id: 'serie', label: 'SERIE', sheetHeader: 'SERIE', editable: true },
			{ id: 'marca', label: 'MARCA', sheetHeader: 'MARCA', editable: true },
			{ id: 'modelo', label: 'MODELO', sheetHeader: 'MODELO', editable: true },
			{ id: 'tipo', label: 'Tipo', sheetHeader: 'TIPO', editable: true },
			{ id: 'no-control', label: 'No. Control', sheetHeader: '# CONTROL', editable: true },
			{ id: 'direccion', label: 'DIRECCION', sheetHeader: 'DIRECCION', editable: true },
		],
		actions: ['consultar', 'editar', 'listar'],
		listLabel: (row) => `${row[0]} — ${row[1]}`,
	},
	'ip-libre': {
		id: 'ip-libre',
		letter: 'f',
		label: 'IP Libre',
		tab: 'IPs Libres',
		keyFieldId: 'ip',
		fields: [
			{ id: 'ip', label: 'IP libre', sheetHeader: 'IP LIBRE', editable: true },
			{ id: 'ultima-actualizacion', label: 'Última actualización', sheetHeader: 'ULTIMA ACTUALIZACION', editable: false },
		],
		// No consultar/editar: ip-libre is browsed via Listar and created via Crear;
		// deleting one (Borrar) is reached by tapping a row in Listar, not a top-level action.
		actions: ['listar', 'crear'],
		listLabel: (row) => row[0],
		autoStamp: { fieldId: 'ultima-actualizacion' },
	},
};

/** Index of the domain's designated key field within `fields` -- see keyFieldId's doc comment. */
export function keyIndexOf(domain: DomainConfig): number {
	return domain.fields.findIndex((f) => f.id === domain.keyFieldId);
}

/** The domain's identifying value for a fetched row, resolved by keyFieldId rather than assumed at row[0]. */
export function keyOf(domain: DomainConfig, row: string[]): string {
	return row[keyIndexOf(domain)] ?? '';
}

export function columnLetter(index: number): string {
	return String.fromCharCode(65 + index);
}

export function quoteSheetName(tab: string): string {
	return `'${tab.replace(/'/g, "''")}'`;
}

export function rangeOf(d: DomainConfig): string {
	const lastColumn = columnLetter(d.fields.length - 1);
	return `${quoteSheetName(d.tab)}!A:${lastColumn}`;
}

const ACTION_LETTERS: Record<ActionId, string> = {
	consultar: 'c',
	editar: 'e',
	listar: 'l',
	crear: 'n',
};

export function aliasFor(action: ActionId, domain: DomainId): string {
	return `/${ACTION_LETTERS[action]}${DOMAINS[domain].letter}`;
}

function domainsSupporting(action: ActionId): DomainId[] {
	return (Object.keys(DOMAINS) as DomainId[]).filter((id) => DOMAINS[id].actions.includes(action));
}

export const ALIASES: string[] = ACTIONS.flatMap((action) => domainsSupporting(action).map((domain) => aliasFor(action, domain)));

export interface AliasRoute {
	action: ActionId;
	domain: DomainConfig;
}

const ALIAS_ROUTES: Record<string, AliasRoute> = Object.fromEntries(
	ACTIONS.flatMap((action) => domainsSupporting(action).map((domain) => [aliasFor(action, domain), { action, domain: DOMAINS[domain] }])),
);

export function resolveAlias(command: string): AliasRoute | null {
	return ALIAS_ROUTES[command] ?? null;
}

const DOMAIN_BY_LETTER: Record<string, DomainConfig> = Object.fromEntries(
	(Object.keys(DOMAINS) as DomainId[]).map((id) => [DOMAINS[id].letter, DOMAINS[id]]),
);

export function domainByLetter(letter: string): DomainConfig | undefined {
	return DOMAIN_BY_LETTER[letter];
}
