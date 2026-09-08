export type DomainId = 'equipo' | 'servidor' | 'impresora';

export interface FieldDef {
	id: string;
	label: string;
	sheetHeader: string;
	editable: boolean;
}

export interface DomainConfig {
	id: DomainId;
	letter: 'e' | 's' | 'i';
	label: string;
	tab: string;
	fields: FieldDef[];
	listLabel: (row: string[]) => string;
	autoStamp?: { fieldId: string };
	/** fieldId consultar falls back to searching (case-insensitive substring) when the exact key lookup misses. */
	searchField?: string;
}

export const DOMAINS: Record<DomainId, DomainConfig> = {
	equipo: {
		id: 'equipo',
		letter: 'e',
		label: 'Equipo',
		tab: 'Control QR',
		fields: [
			{ id: 'no-control', label: 'No. Control', sheetHeader: 'NO. CONTROL', editable: false },
			{ id: 'usuario', label: 'Usuario', sheetHeader: 'USUARIO', editable: true },
			{ id: 'ip', label: 'IP', sheetHeader: 'IP', editable: true },
			{ id: 'hostname', label: 'Hostname', sheetHeader: 'HOSTNAME', editable: true },
			{ id: 'direccion', label: 'Dirección', sheetHeader: 'DIRECCION', editable: true },
			{ id: 'subdireccion', label: 'Subdirección', sheetHeader: 'SUBDIRECCION', editable: true },
		],
		listLabel: (row) => `${row[0]} — ${row[1]}`,
		searchField: 'usuario',
	},
	servidor: {
		id: 'servidor',
		letter: 's',
		label: 'Servidor',
		tab: 'Servidores',
		fields: [
			{ id: 'ip', label: 'IP', sheetHeader: 'IP', editable: false },
			{ id: 'nombre', label: 'NOMBRE', sheetHeader: 'NOMBRE', editable: true },
			{ id: 'sistema', label: 'SISTEMA', sheetHeader: 'SISTEMA', editable: true },
			{ id: 'ultima-actualizacion', label: 'ULTIMA ACTUALIZACION', sheetHeader: 'ULTIMA ACTUALIZACION', editable: true },
			{ id: 'estado', label: 'ESTADO', sheetHeader: 'ESTADO', editable: true },
			{ id: 'direccion', label: 'DIRECCION', sheetHeader: 'DIRECCION', editable: true },
			{ id: 'notas', label: 'NOTAS', sheetHeader: 'NOTAS', editable: true },
		],
		listLabel: (row) => `${row[0]} — ${row[1]}`,
		autoStamp: { fieldId: 'ultima-actualizacion' },
	},
	impresora: {
		id: 'impresora',
		letter: 'i',
		label: 'Impresora',
		tab: 'Impresoras',
		fields: [
			{ id: 'ip', label: 'IP', sheetHeader: 'IP', editable: false },
			{ id: 'ubicacion', label: 'UBICACION', sheetHeader: 'UBICACION', editable: true },
			{ id: 'serie', label: 'SERIE', sheetHeader: 'SERIE', editable: true },
			{ id: 'marca', label: 'MARCA', sheetHeader: 'MARCA', editable: true },
			{ id: 'modelo', label: 'MODELO', sheetHeader: 'MODELO', editable: true },
			{ id: 'tipo', label: 'TIPO', sheetHeader: 'TIPO', editable: true },
			{ id: 'no-control', label: 'No. Control', sheetHeader: '# CONTROL', editable: true },
			{ id: 'direccion', label: 'DIRECCION', sheetHeader: 'DIRECCION', editable: true },
		],
		listLabel: (row) => `${row[0]} — ${row[1]}`,
	},
};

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

export const ACTIONS = ['consultar', 'editar', 'listar'] as const;
export type ActionId = (typeof ACTIONS)[number];

const ACTION_LETTERS: Record<ActionId, string> = {
	consultar: 'c',
	editar: 'e',
	listar: 'l',
};

export function aliasFor(action: ActionId, domain: DomainId): string {
	return `/${ACTION_LETTERS[action]}${DOMAINS[domain].letter}`;
}

export const ALIASES: string[] = ACTIONS.flatMap((action) =>
	(Object.keys(DOMAINS) as DomainId[]).map((domain) => aliasFor(action, domain)),
);

export interface AliasRoute {
	action: ActionId;
	domain: DomainConfig;
}

const ALIAS_ROUTES: Record<string, AliasRoute> = Object.fromEntries(
	ACTIONS.flatMap((action) =>
		(Object.keys(DOMAINS) as DomainId[]).map((domain) => [aliasFor(action, domain), { action, domain: DOMAINS[domain] }]),
	),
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
