import { describe, expect, it } from 'vitest';
import {
	ALIASES,
	aliasFor,
	columnLetter,
	DOMAINS,
	domainByLetter,
	keyIndexOf,
	keyOf,
	rangeOf,
	resolveAlias,
	type DomainConfig,
} from '../src/domains';

describe('domains registry', () => {
	it('equipo.listLabel shows usuario + IP on separate lines -- IP is more commonly used to spot a device than its control number', () => {
		const row = ['jperez', '10.0.0.55', '00:11:22:33:44:55', 'PC-01', 'Piso 3', 'Sistemas', 'EQ-01'];
		expect(DOMAINS.equipo.listLabel(row)).toBe('jperez\n10.0.0.55');
	});

	it('generates exactly 12 unique aliases (3 actions x 3 domains, plus crear for equipo, plus listar+crear for ip-libre)', () => {
		expect(ALIASES).toHaveLength(12);
		expect(new Set(ALIASES).size).toBe(12);
		expect(new Set(ALIASES)).toEqual(new Set(['/ce', '/cs', '/ci', '/ee', '/es', '/ei', '/le', '/ls', '/li', '/lf', '/ne', '/nf']));
	});

	it.each([
		[0, 'A'],
		[1, 'B'],
		[2, 'C'],
		[3, 'D'],
		[4, 'E'],
		[5, 'F'],
		[6, 'G'],
		[7, 'H'],
	])('columnLetter(%i) === %s', (index, letter) => {
		expect(columnLetter(index)).toBe(letter);
	});

	it('rangeOf quotes the tab name and derives the last column from field count', () => {
		expect(rangeOf(DOMAINS.equipo)).toBe("'Inventario Equipos'!A:X");
		expect(rangeOf(DOMAINS.servidor)).toBe("'Servidores'!A:G");
		expect(rangeOf(DOMAINS.impresora)).toBe("'Impresoras'!A:H");
	});

	it('rangeOf escapes an embedded single quote in a tab name', () => {
		const fake: DomainConfig = {
			id: 'equipo',
			letter: 'e',
			label: 'Fake',
			tab: "O'Brien's Sheet",
			keyFieldId: 'k',
			fields: [{ id: 'k', label: 'K', sheetHeader: 'K', editable: false }],
			actions: ['listar'],
			listLabel: (row) => row[0],
		};

		expect(rangeOf(fake)).toBe("'O''Brien''s Sheet'!A:A");
	});

	it("the keyFieldId-designated field is the lookup key column for all three domains -- equipo's is NOT fields[0] (see keyIndexOf/keyOf)", () => {
		expect(DOMAINS.equipo.keyFieldId).toBe('no-control');
		expect(DOMAINS.equipo.fields[keyIndexOf(DOMAINS.equipo)].sheetHeader).toBe('NO. CONTROL');
		expect(DOMAINS.servidor.keyFieldId).toBe('ip');
		expect(DOMAINS.servidor.fields[0].sheetHeader).toBe('IP');
		expect(DOMAINS.impresora.keyFieldId).toBe('ip');
		expect(DOMAINS.impresora.fields[0].sheetHeader).toBe('IP');
	});

	it('only equipo declares a searchField, for the name-based consultar fallback', () => {
		expect(DOMAINS.equipo.searchField).toBe('usuario');
		expect(DOMAINS.servidor.searchField).toBeUndefined();
		expect(DOMAINS.impresora.searchField).toBeUndefined();
	});

	it('impresora renders the "# CONTROL" sheet header as the "No. Control" UI label', () => {
		const field = DOMAINS.impresora.fields.find((f) => f.sheetHeader === '# CONTROL');
		expect(field?.label).toBe('No. Control');
	});

	it('only servidor and ip-libre declare autoStamp', () => {
		expect(DOMAINS.equipo.autoStamp).toBeUndefined();
		expect(DOMAINS.servidor.autoStamp).toEqual({ fieldId: 'ultima-actualizacion' });
		expect(DOMAINS.impresora.autoStamp).toBeUndefined();
		expect(DOMAINS['ip-libre'].autoStamp).toEqual({ fieldId: 'ultima-actualizacion' });
	});

	it('resolveAlias maps each generated alias back to its (action, domain) pair', () => {
		expect(resolveAlias('/cs')).toEqual({ action: 'consultar', domain: DOMAINS.servidor });
		expect(resolveAlias('/ee')).toEqual({ action: 'editar', domain: DOMAINS.equipo });
		expect(resolveAlias('/li')).toEqual({ action: 'listar', domain: DOMAINS.impresora });
		expect(resolveAlias('/lf')).toEqual({ action: 'listar', domain: DOMAINS['ip-libre'] });
		expect(resolveAlias('/nf')).toEqual({ action: 'crear', domain: DOMAINS['ip-libre'] });
		expect(resolveAlias('/ne')).toEqual({ action: 'crear', domain: DOMAINS.equipo });
	});

	it('resolveAlias returns null for a command that is not one of the 12 generated aliases', () => {
		expect(resolveAlias('/foo')).toBeNull();
		expect(resolveAlias('/consultar')).toBeNull();
		// ip-libre has no consultar/editar action, so these must not resolve.
		expect(resolveAlias('/cf')).toBeNull();
		expect(resolveAlias('/ef')).toBeNull();
	});

	it('domainByLetter resolves each of the 4 domain letters used in callback_data', () => {
		expect(domainByLetter('e')).toBe(DOMAINS.equipo);
		expect(domainByLetter('s')).toBe(DOMAINS.servidor);
		expect(domainByLetter('i')).toBe(DOMAINS.impresora);
		expect(domainByLetter('f')).toBe(DOMAINS['ip-libre']);
	});

	it('domainByLetter returns undefined for an unknown letter', () => {
		expect(domainByLetter('x')).toBeUndefined();
	});

	describe('ip-libre domain', () => {
		it('registers the "IPs Libres" tab with the IP LIBRE key column and an auto-stamped ULTIMA ACTUALIZACION column', () => {
			const domain = DOMAINS['ip-libre'];
			expect(domain.tab).toBe('IPs Libres');
			expect(domain.letter).toBe('f');
			expect(domain.fields.map((f) => f.sheetHeader)).toEqual(['IP LIBRE', 'ULTIMA ACTUALIZACION']);
			expect(domain.fields[0]).toMatchObject({ id: 'ip', editable: true });
			expect(domain.fields[1]).toMatchObject({ id: 'ultima-actualizacion', editable: false });
		});

		it('only supports listar and crear (no consultar/editar)', () => {
			expect(DOMAINS['ip-libre'].actions).toEqual(['listar', 'crear']);
		});

		it('lists the IP itself as the row label', () => {
			expect(DOMAINS['ip-libre'].listLabel(['10.0.0.5', '2026-01-01'])).toBe('10.0.0.5');
		});
	});

	it('equipo adds crear (guided Crear flow assigning an IP from IPs Libres) to its original 3 actions', () => {
		expect(DOMAINS.equipo.actions).toEqual(['consultar', 'editar', 'listar', 'crear']);
	});

	it('servidor/impresora keep their original 3-action set unchanged', () => {
		expect(DOMAINS.servidor.actions).toEqual(['consultar', 'editar', 'listar']);
		expect(DOMAINS.impresora.actions).toEqual(['consultar', 'editar', 'listar']);
	});

	it('aliasFor derives the crear alias from the action letter "n" (nuevo) and the ip-libre domain letter "f" (free)', () => {
		expect(aliasFor('crear', 'ip-libre')).toBe('/nf');
	});

	describe('keyIndexOf / keyOf', () => {
		it("finds the key column by keyFieldId, not by assuming index 0 -- equipo's key (NO. CONTROL) lives last", () => {
			expect(keyIndexOf(DOMAINS.equipo)).toBe(6);
			expect(keyIndexOf(DOMAINS.servidor)).toBe(0);
			expect(keyIndexOf(DOMAINS.impresora)).toBe(0);
		});

		it('keyOf reads the row value at that resolved index', () => {
			const row = ['jperez', '10.0.0.55', '00:11:22:33:44:55', 'PC-01', 'Piso 3', 'Sistemas', 'EQ-01'];
			expect(keyOf(DOMAINS.equipo, row)).toBe('EQ-01');
			expect(keyOf(DOMAINS.servidor, ['10.0.0.1', 'srv'])).toBe('10.0.0.1');
		});
	});
});

describe("equipo's view-only extra columns (H..X, shown via Ver más)", () => {
	const EXTRA_HEADERS = [
		'REVISADO',
		'MARCA',
		'MODELO',
		'PC / LAPTOP',
		'PROCESADOR',
		'GHz',
		'RAM INSTALADA',
		'MODULOS INSTALADOS',
		'SLOTS RAM',
		'RAM MAX (GB)',
		'TIPO RAM',
		'TIPO DISCO',
		'DISCO (GB)',
		'CANTIDAD REQUERIDA (CAMBIO)',
		'CAMBIO DE EQUIPO',
		'S.O',
		'OBSERVACIONES',
	];

	it('keeps A..G exactly as before (key still at G), then the 17 extras in sheet order from column H', () => {
		const headers = DOMAINS.equipo.fields.map((f) => f.sheetHeader);
		expect(headers.slice(0, 7)).toEqual(['USUARIO', 'IP', 'MAC ADDRESS', 'HOSTNAME', 'DIRECCION', 'SUBDIRECCION', 'NO. CONTROL']);
		expect(headers.slice(7)).toEqual(EXTRA_HEADERS);
		expect(keyIndexOf(DOMAINS.equipo)).toBe(6);
	});

	it('flags exactly the extras (and only on equipo), all non-editable', () => {
		const extras = DOMAINS.equipo.fields.filter((f) => f.extra);
		expect(extras.map((f) => f.sheetHeader)).toEqual(EXTRA_HEADERS);
		expect(extras.every((f) => !f.editable)).toBe(true);
		expect(DOMAINS.equipo.fields.slice(0, 7).some((f) => f.extra)).toBe(false);
		for (const id of ['servidor', 'impresora', 'ip-libre'] as const) {
			expect(DOMAINS[id].fields.some((f) => f.extra)).toBe(false);
		}
	});
});
