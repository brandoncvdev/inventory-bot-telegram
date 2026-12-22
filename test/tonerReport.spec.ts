import { describe, expect, it } from 'vitest';
import { buildTonerReportCsv, latestReadingByIp, stockByIp } from '../src/tonerReport';

// Impresora row shape: ip, ubicacion, serie, marca, modelo, tipo, no-control, direccion.
function printerRow(overrides: Partial<{ ip: string; ubicacion: string; modelo: string; tipo: string; noControl: string }> = {}) {
	return [
		overrides.ip ?? '172.16.1.001',
		overrides.ubicacion ?? 'Piso 1',
		'serie',
		'marca',
		overrides.modelo ?? 'HP-2055',
		overrides.tipo ?? 'B/N',
		overrides.noControl ?? 'CTRL-1',
		'direccion',
	];
}

describe('tonerReport.ts', () => {
	describe('latestReadingByIp', () => {
		it('keeps only the most recent (last-in-order) reading per IP', () => {
			const rows = [
				['2026-08-01', '10.0.0.1', '80', '', '', '', 'Juan'],
				['2026-08-05', '10.0.0.1', '40', '', '', '', 'Juan'],
				['2026-08-02', '10.0.0.2', '92', '32', '27', '93', 'Ana'],
			];

			const map = latestReadingByIp(rows);

			expect(map.get('10.0.0.1')).toEqual({ fecha: '2026-08-05', negro: '40', azul: undefined, rosa: undefined, amarillo: undefined });
			expect(map.get('10.0.0.2')).toEqual({ fecha: '2026-08-02', negro: '92', azul: '32', rosa: '27', amarillo: '93' });
		});

		it('picks the reading with the latest FECHA even when an older one sits further down the sheet', () => {
			const rows = [
				['2026-08-05', '10.0.0.1', '40', '', '', '', 'Juan'],
				['2026-07-01', '10.0.0.1', '90', '', '', '', 'seed'],
			];

			expect(latestReadingByIp(rows).get('10.0.0.1')).toEqual({
				fecha: '2026-08-05',
				negro: '40',
				azul: undefined,
				rosa: undefined,
				amarillo: undefined,
			});
		});

		it('on the same FECHA, the row further down the sheet wins', () => {
			const rows = [
				['2026-08-05', '10.0.0.1', '40', '', '', '', 'Juan'],
				['2026-08-05', '10.0.0.1', '35', '', '', '', 'Juan'],
			];

			expect(latestReadingByIp(rows).get('10.0.0.1')?.negro).toBe('35');
		});

		it('ignores surrounding whitespace in the IP cell', () => {
			const rows = [
				['2026-08-01', '10.0.0.1', '80', '', '', '', 'Juan'],
				['2026-08-05', ' 10.0.0.1 ', '40', '', '', '', 'Juan'],
			];

			const map = latestReadingByIp(rows);

			expect(map.size).toBe(1);
			expect(map.get('10.0.0.1')?.negro).toBe('40');
		});

		it('skips rows with no IP', () => {
			expect(latestReadingByIp([['2026-08-01', '   ', '80']]).size).toBe(0);
			expect(latestReadingByIp([['2026-08-01', '', '80']]).size).toBe(0);
		});
	});

	describe('stockByIp', () => {
		it('builds an IP -> per-color stock map directly from the one-row-per-printer shape', () => {
			const rows = [
				['172.16.1.28', 'X4300LX', '', '1', '1', '', '2026-08-01'],
				['172.16.1.72', 'E73130', '3', '', '', '', '2026-08-01'],
			];

			const map = stockByIp(rows);

			expect(map.get('172.16.1.28')).toEqual({ negro: 0, azul: 1, rosa: 1, amarillo: 0 });
			expect(map.get('172.16.1.72')).toEqual({ negro: 3, azul: 0, rosa: 0, amarillo: 0 });
		});

		it('returns an empty map for no stock rows', () => {
			expect(stockByIp([]).size).toBe(0);
		});

		it('skips rows with no IP', () => {
			expect(stockByIp([['', 'X4300LX', '1', '', '', '', '2026-08-01']]).size).toBe(0);
		});

		it('last row wins if two rows somehow share the same IP (defensive, never throws)', () => {
			const rows = [
				['172.16.1.72', 'E73130', '2', '', '', '', '2026-08-01'],
				['172.16.1.72', 'E73130', '5', '', '', '', '2026-08-02'],
			];

			expect(stockByIp(rows).get('172.16.1.72')?.negro).toBe(5);
		});
	});

	describe('buildTonerReportCsv', () => {
		it('matches a printer whose IP cell has surrounding whitespace to its reading', () => {
			const printers = [printerRow({ ip: '10.0.0.1 ', noControl: 'PADDED' })];
			const readings = latestReadingByIp([['2026-09-01', '10.0.0.1', '55', '', '', '']]);

			const csv = buildTonerReportCsv(printers, readings, new Map());

			expect(csv).toContain('10.0.0.1,Piso 1,HP-2055,PADDED,55%,0,2026-09-01');
			expect(csv.split('SIN LECTURAS REGISTRADAS')[1]).not.toContain('PADDED');
		});

		it('sections B/N and Color separately, both sorted ascending by urgency (lowest first)', () => {
			const printers = [
				printerRow({ ip: '10.0.0.1', tipo: 'B/N', noControl: 'BN-HIGH' }),
				printerRow({ ip: '10.0.0.2', tipo: 'B/N', noControl: 'BN-LOW' }),
				printerRow({ ip: '10.0.0.3', tipo: 'COLOR', noControl: 'COLOR-HIGH' }),
				printerRow({ ip: '10.0.0.4', tipo: 'COLOR', noControl: 'COLOR-LOW' }),
			];
			const readings = latestReadingByIp([
				['2026-09-01', '10.0.0.1', '80', '', '', ''],
				['2026-09-01', '10.0.0.2', '10', '', '', ''],
				['2026-09-01', '10.0.0.3', '90', '85', '95', '88'],
				['2026-09-01', '10.0.0.4', '90', '85', '5', '88'],
			]);

			const csv = buildTonerReportCsv(printers, readings, new Map());

			const bnIndex = csv.indexOf('BN-LOW');
			const bnHighIndex = csv.indexOf('BN-HIGH');
			expect(bnIndex).toBeGreaterThan(0);
			expect(bnIndex).toBeLessThan(bnHighIndex);

			const colorLowIndex = csv.indexOf('COLOR-LOW');
			const colorHighIndex = csv.indexOf('COLOR-HIGH');
			expect(colorLowIndex).toBeLessThan(colorHighIndex);
		});

		it('a qualitative "bajo" reading sorts as the most urgent, ahead of any numeric value', () => {
			const printers = [printerRow({ ip: '10.0.0.1', noControl: 'NUM-LOW' }), printerRow({ ip: '10.0.0.2', noControl: 'BAJO' })];
			const readings = latestReadingByIp([
				['2026-09-01', '10.0.0.1', '1', '', '', ''],
				['2026-09-01', '10.0.0.2', 'bajo', '', '', ''],
			]);

			const csv = buildTonerReportCsv(printers, readings, new Map());

			expect(csv.indexOf('BAJO')).toBeLessThan(csv.indexOf('NUM-LOW'));
		});

		it('"bien" sorts as the least urgent, behind every numeric value', () => {
			const printers = [printerRow({ ip: '10.0.0.1', noControl: 'NUM-HIGH' }), printerRow({ ip: '10.0.0.2', noControl: 'BIEN' })];
			const readings = latestReadingByIp([
				['2026-09-01', '10.0.0.1', '99', '', '', ''],
				['2026-09-01', '10.0.0.2', 'bien', '', '', ''],
			]);

			const csv = buildTonerReportCsv(printers, readings, new Map());

			expect(csv.indexOf('NUM-HIGH')).toBeLessThan(csv.indexOf('BIEN'));
		});

		it('a color printer sorts by its single worst channel, not an average', () => {
			// P1's worst channel (rosa=5) is far below P2's worst (azul=40) even
			// though P1's other channels are all high -- the worst channel alone
			// should decide urgency.
			const printers = [
				printerRow({ ip: '10.0.0.1', tipo: 'COLOR', noControl: 'WORST-ROSA' }),
				printerRow({ ip: '10.0.0.2', tipo: 'COLOR', noControl: 'ALL-MEDIUM' }),
			];
			const readings = latestReadingByIp([
				['2026-09-01', '10.0.0.1', '95', '90', '5', '92'],
				['2026-09-01', '10.0.0.2', '45', '40', '48', '46'],
			]);

			const csv = buildTonerReportCsv(printers, readings, new Map());

			expect(csv.indexOf('WORST-ROSA')).toBeLessThan(csv.indexOf('ALL-MEDIUM'));
		});

		it('printers with no reading at all land in their own section, sorted by IP', () => {
			const printers = [
				printerRow({ ip: '10.0.0.9', noControl: 'NO-READING-B' }),
				printerRow({ ip: '10.0.0.5', noControl: 'NO-READING-A' }),
			];

			const csv = buildTonerReportCsv(printers, new Map(), new Map());

			expect(csv).toContain('SIN LECTURAS REGISTRADAS');
			expect(csv.indexOf('NO-READING-A')).toBeLessThan(csv.indexOf('NO-READING-B'));
		});

		it("includes the stock count for the printer's own row next to its level", () => {
			const printers = [printerRow({ ip: '10.0.0.1', modelo: 'HP-2055' })];
			const readings = latestReadingByIp([['2026-09-01', '10.0.0.1', '15', '', '', '']]);
			const stock = stockByIp([['10.0.0.1', 'HP-2055', '1', '', '', '', '2026-09-01']]);

			const csv = buildTonerReportCsv(printers, readings, stock);
			const line = csv.split('\n').find((l) => l.includes('10.0.0.1'))!;

			expect(line).toContain('15%');
			expect(line.split(',')).toContain('1');
		});

		it('shows "bien"/"bajo" as plain words (no "%") when the reading is qualitative', () => {
			const printers = [printerRow({ ip: '10.0.0.1' })];
			const readings = latestReadingByIp([['2026-09-01', '10.0.0.1', 'bajo', '', '', '']]);

			const csv = buildTonerReportCsv(printers, readings, new Map());
			const line = csv.split('\n').find((l) => l.includes('10.0.0.1'))!;

			expect(line).toContain('bajo');
			expect(line).not.toContain('bajo%');
		});

		it("returns plain text with no BOM -- encoding is sendDocument's job, not this function's", () => {
			const csv = buildTonerReportCsv([], new Map(), new Map());

			expect(csv.charCodeAt(0)).not.toBe(0xfeff);
			expect(csv).toContain('Ubicación');
		});

		it('quotes a value containing a comma, per standard CSV escaping', () => {
			const printers = [printerRow({ ip: '10.0.0.1', ubicacion: 'Piso 2, ala norte' })];

			const csv = buildTonerReportCsv(printers, new Map(), new Map());

			expect(csv).toContain('"Piso 2, ala norte"');
		});
	});
});
