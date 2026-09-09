import { describe, expect, it } from 'vitest';
import { compareIpv4, findInsertionIndex, isValidIpv4 } from '../src/ip';

describe('isValidIpv4', () => {
	it.each(['10.0.0.5', '10.0.0.12', '0.0.0.0', '255.255.255.255', '172.16.1.1'])('accepts a well-formed IPv4 address: %s', (ip) => {
		expect(isValidIpv4(ip)).toBe(true);
	});

	it.each([
		['10.0.0', 'missing an octet'],
		['10.0.0.5.6', 'too many octets'],
		['10.0.0.256', 'an octet over 255'],
		['10.0.0.-1', 'a negative octet'],
		['10.0.0.a', 'a non-numeric octet'],
		['10.0.0.', 'trailing dot'],
		['', 'empty string'],
		['not an ip', 'plain text'],
		['10,0,0,5', 'commas instead of dots'],
	])('rejects "%s" (%s)', (value) => {
		expect(isValidIpv4(value)).toBe(false);
	});
});

describe('compareIpv4', () => {
	it('sorts numerically per-octet, not lexicographically ("10.0.0.9" before "10.0.0.10")', () => {
		expect(compareIpv4('10.0.0.9', '10.0.0.10')).toBeLessThan(0);
		expect(compareIpv4('10.0.0.10', '10.0.0.9')).toBeGreaterThan(0);
	});

	it('compares earlier octets first', () => {
		expect(compareIpv4('9.0.0.0', '10.0.0.0')).toBeLessThan(0);
		expect(compareIpv4('10.0.0.0', '9.0.0.0')).toBeGreaterThan(0);
	});

	it('returns 0 for equal addresses', () => {
		expect(compareIpv4('10.0.0.5', '10.0.0.5')).toBe(0);
	});
});

describe('findInsertionIndex', () => {
	it('returns 0 for an empty list', () => {
		expect(findInsertionIndex([], '10.0.0.5')).toBe(0);
	});

	it('inserts a new minimum at the front', () => {
		expect(findInsertionIndex(['10.0.0.5', '10.0.0.12'], '10.0.0.1')).toBe(0);
	});

	it('inserts a new maximum at the end', () => {
		expect(findInsertionIndex(['10.0.0.5', '10.0.0.12'], '10.0.0.20')).toBe(2);
	});

	it('inserts numerically between neighbors, not lexicographically', () => {
		// Lexicographic order would put "10.0.0.10" before "10.0.0.9"; ascending
		// numeric order must not.
		expect(findInsertionIndex(['10.0.0.5', '10.0.0.9', '10.0.0.20'], '10.0.0.10')).toBe(2);
	});

	it('finds the middle position in a longer ascending list', () => {
		expect(findInsertionIndex(['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.10'], '10.0.0.5')).toBe(3);
	});
});
