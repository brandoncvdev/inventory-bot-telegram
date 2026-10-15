import { describe, expect, it } from 'vitest';
import { EQUIPO_AREAS, findEquipoArea, nextNoControl, pickDireccion } from '../src/equipoControl';

describe('EQUIPO_AREAS', () => {
	it('lists the 8 áreas in order, each prefix unique', () => {
		expect(EQUIPO_AREAS.map((a) => a.prefix)).toEqual(['DA', 'DG', 'DJ', 'DPL', 'DOPS', 'DPF', 'DTIC', 'VIS']);
	});

	it('maps each prefix to its full name (the DIRECCION fallback)', () => {
		expect(findEquipoArea('DPF')?.name).toBe('Dirección de Presupuesto y Finanzas');
		expect(findEquipoArea('DOPS')?.name).toBe('Dirección de Operaciones y Soporte');
		expect(findEquipoArea('VIS')?.name).toBe('Visitante');
	});

	it('findEquipoArea returns undefined for an unknown prefix', () => {
		expect(findEquipoArea('XX')).toBeUndefined();
	});
});

describe('nextNoControl', () => {
	it('starts at 001 when the prefix has never been used', () => {
		expect(nextNoControl('DPF', [])).toBe('DPF-001');
		expect(nextNoControl('DPF', ['DA-004', '', 'random'])).toBe('DPF-001');
	});

	it('is MAX + 1, not the row count -- gaps from deletions never cause a duplicate', () => {
		expect(nextNoControl('DPF', ['DPF-001', 'DPF-020', 'DPF-005'])).toBe('DPF-021');
	});

	it('zero-pads to 3 digits and grows past 999 without truncation', () => {
		expect(nextNoControl('DA', ['DA-8'])).toBe('DA-009');
		expect(nextNoControl('DA', ['DA-999'])).toBe('DA-1000');
		expect(nextNoControl('DA', ['DA-1000'])).toBe('DA-1001');
	});

	it('matches the exact prefix only -- DP never counts DPF-/DPL-, DPF never counts DPFX-', () => {
		const values = ['DPF-050', 'DPL-070', 'DP-003', 'DPFX-090'];
		expect(nextNoControl('DP', values)).toBe('DP-004');
		expect(nextNoControl('DPF', values)).toBe('DPF-051');
		expect(nextNoControl('DPL', values)).toBe('DPL-071');
	});

	it('trims and matches case-insensitively, always emitting the canonical uppercase prefix', () => {
		expect(nextNoControl('DPF', ['  dpf-007 ', 'Dpf-002'])).toBe('DPF-008');
	});

	it('ignores values that only look similar (suffixes, missing digits, spaces inside)', () => {
		expect(nextNoControl('DPF', ['DPF-010A', 'DPF-', 'DPF 011', 'X-DPF-012', 'DPF-003'])).toBe('DPF-004');
	});
});

describe('pickDireccion', () => {
	const area = (prefix: string) => findEquipoArea(prefix)!;

	it('picks the most frequent non-blank trimmed DIRECCION among the prefix rows', () => {
		const rows = [
			{ noControl: 'DPF-001', direccion: 'Presupuesto y Finanzas' },
			{ noControl: 'DPF-002', direccion: ' DPYC ' },
			{ noControl: 'DPF-003', direccion: 'DPYC' },
			{ noControl: 'DA-001', direccion: 'DPYC' },
			{ noControl: 'DA-002', direccion: 'DPYC' },
		];
		expect(pickDireccion(area('DPF'), rows)).toBe('DPYC');
	});

	it('breaks a tie by first encountered', () => {
		const rows = [
			{ noControl: 'DPF-001', direccion: 'B' },
			{ noControl: 'DPF-002', direccion: 'A' },
			{ noControl: 'DPF-003', direccion: 'A' },
			{ noControl: 'DPF-004', direccion: 'B' },
		];
		expect(pickDireccion(area('DPF'), rows)).toBe('B');
	});

	it('ignores blank DIRECCION values and matches the prefix like nextNoControl does', () => {
		const rows = [
			{ noControl: ' dpf-001 ', direccion: '   ' },
			{ noControl: 'DPF-002', direccion: 'Finanzas' },
			{ noControl: 'DPFX-003', direccion: 'Otra' },
			{ noControl: 'DPFX-004', direccion: 'Otra' },
		];
		expect(pickDireccion(area('DPF'), rows)).toBe('Finanzas');
	});

	it("falls back to the área's full name when no prefix row has a DIRECCION", () => {
		expect(pickDireccion(area('DPF'), [{ noControl: 'DPF-001', direccion: '' }])).toBe('Dirección de Presupuesto y Finanzas');
		expect(pickDireccion(area('VIS'), [])).toBe('Visitante');
	});

	it('VIS prefers an existing VIS-* DIRECCION too', () => {
		expect(pickDireccion(area('VIS'), [{ noControl: 'VIS-001', direccion: 'VISITANTES' }])).toBe('VISITANTES');
	});
});
