import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	configureTimezone,
	DEFAULT_LOW_TONER_THRESHOLD,
	DEFAULT_TIMEZONE,
	getTimezone,
	nowInTimezone,
	resolveLowTonerThreshold,
	resolveTimezone,
	todayInTimezone,
} from '../src/config';

describe('config.ts', () => {
	afterEach(() => {
		configureTimezone(undefined);
		vi.useRealTimers();
	});

	describe('resolveTimezone', () => {
		it("keeps today's default (America/Mexico_City) when unset or blank", () => {
			expect(DEFAULT_TIMEZONE).toBe('America/Mexico_City');
			expect(resolveTimezone(undefined)).toBe('America/Mexico_City');
			expect(resolveTimezone('   ')).toBe('America/Mexico_City');
		});

		it('accepts a valid IANA time zone (trimmed)', () => {
			expect(resolveTimezone(' America/Bogota ')).toBe('America/Bogota');
			expect(resolveTimezone('UTC')).toBe('UTC');
		});

		it('falls back to the default for an unknown time zone', () => {
			expect(resolveTimezone('Mars/Olympus_Mons')).toBe('America/Mexico_City');
			expect(resolveTimezone('not a zone')).toBe('America/Mexico_City');
		});
	});

	describe('resolveLowTonerThreshold', () => {
		it("keeps today's default (20) when unset or blank", () => {
			expect(DEFAULT_LOW_TONER_THRESHOLD).toBe(20);
			expect(resolveLowTonerThreshold(undefined)).toBe(20);
			expect(resolveLowTonerThreshold('')).toBe(20);
		});

		it('accepts a whole percentage from 0 to 100 (trimmed)', () => {
			expect(resolveLowTonerThreshold(' 15 ')).toBe(15);
			expect(resolveLowTonerThreshold('0')).toBe(0);
			expect(resolveLowTonerThreshold('100')).toBe(100);
		});

		it.each(['abc', '-5', '101', '150', '12.5', '1e1', '15%'])('falls back to 20 for %j', (raw) => {
			expect(resolveLowTonerThreshold(raw)).toBe(20);
		});
	});

	describe('configured time zone', () => {
		it('defaults to America/Mexico_City and stamps dates there', () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-10T03:30:00Z'));

			expect(getTimezone()).toBe('America/Mexico_City');
			// 03:30 UTC is still the previous evening in Mexico City (UTC-6).
			expect(todayInTimezone()).toBe('2026-03-09');
			expect(nowInTimezone()).toBe('2026-03-09 21:30');
		});

		it('stamps dates in the configured TIMEZONE', () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-03-10T03:30:00Z'));

			configureTimezone('UTC');

			expect(getTimezone()).toBe('UTC');
			expect(todayInTimezone()).toBe('2026-03-10');
			expect(nowInTimezone()).toBe('2026-03-10 03:30');
		});

		it('an invalid TIMEZONE configures the default instead', () => {
			configureTimezone('UTC');
			configureTimezone('Nope/Nowhere');

			expect(getTimezone()).toBe('America/Mexico_City');
		});
	});
});
