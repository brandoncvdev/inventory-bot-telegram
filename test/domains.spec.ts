import { describe, expect, it } from 'vitest';
import { ALIASES, columnLetter, DOMAINS, domainByLetter, rangeOf, resolveAlias, type DomainConfig } from '../src/domains';

describe('domains registry', () => {
	it('generates exactly 9 unique aliases (3 actions x 3 domains)', () => {
		expect(ALIASES).toHaveLength(9);
		expect(new Set(ALIASES).size).toBe(9);
		expect(new Set(ALIASES)).toEqual(new Set(['/ce', '/cs', '/ci', '/ee', '/es', '/ei', '/le', '/ls', '/li']));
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
		expect(rangeOf(DOMAINS.equipo)).toBe("'Control QR'!A:F");
		expect(rangeOf(DOMAINS.servidor)).toBe("'Servidores'!A:G");
		expect(rangeOf(DOMAINS.impresora)).toBe("'Impresoras'!A:H");
	});

	it('rangeOf escapes an embedded single quote in a tab name', () => {
		const fake: DomainConfig = {
			id: 'equipo',
			letter: 'e',
			label: 'Fake',
			tab: "O'Brien's Sheet",
			fields: [{ id: 'k', label: 'K', sheetHeader: 'K', editable: false }],
			listLabel: (row) => row[0],
		};

		expect(rangeOf(fake)).toBe("'O''Brien''s Sheet'!A:A");
	});

	it('fields[0] is the lookup key column for all three domains', () => {
		expect(DOMAINS.equipo.fields[0].sheetHeader).toBe('NO. CONTROL');
		expect(DOMAINS.servidor.fields[0].sheetHeader).toBe('IP');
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

	it('only servidor declares autoStamp', () => {
		expect(DOMAINS.equipo.autoStamp).toBeUndefined();
		expect(DOMAINS.servidor.autoStamp).toEqual({ fieldId: 'ultima-actualizacion' });
		expect(DOMAINS.impresora.autoStamp).toBeUndefined();
	});

	it('resolveAlias maps each generated alias back to its (action, domain) pair', () => {
		expect(resolveAlias('/cs')).toEqual({ action: 'consultar', domain: DOMAINS.servidor });
		expect(resolveAlias('/ee')).toEqual({ action: 'editar', domain: DOMAINS.equipo });
		expect(resolveAlias('/li')).toEqual({ action: 'listar', domain: DOMAINS.impresora });
	});

	it('resolveAlias returns null for a command that is not one of the 9 generated aliases', () => {
		expect(resolveAlias('/foo')).toBeNull();
		expect(resolveAlias('/consultar')).toBeNull();
	});

	it('domainByLetter resolves each of the 3 domain letters used in callback_data', () => {
		expect(domainByLetter('e')).toBe(DOMAINS.equipo);
		expect(domainByLetter('s')).toBe(DOMAINS.servidor);
		expect(domainByLetter('i')).toBe(DOMAINS.impresora);
	});

	it('domainByLetter returns undefined for an unknown letter', () => {
		expect(domainByLetter('x')).toBeUndefined();
	});
});
