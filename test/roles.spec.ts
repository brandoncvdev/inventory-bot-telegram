import { describe, expect, it } from 'vitest';
import { hasRole, parseUserRoles, type Role } from '../src/roles';

describe('roles.ts', () => {
	describe('parseUserRoles', () => {
		it('parses "id:role" entries into a Map keyed by user id', () => {
			const roles = parseUserRoles('111111111:admin,222222222:editor,333333333:viewer');

			expect(roles.get('111111111')).toBe('admin');
			expect(roles.get('222222222')).toBe('editor');
			expect(roles.get('333333333')).toBe('viewer');
			expect(roles.size).toBe(3);
		});

		it('treats a bare numeric id with no ":role" suffix as admin (legacy migration shim)', () => {
			const roles = parseUserRoles('111111111,222222222');

			expect(roles.get('111111111')).toBe('admin');
			expect(roles.get('222222222')).toBe('admin');
		});

		it('supports a mix of legacy bare ids and new "id:role" entries in the same value', () => {
			const roles = parseUserRoles('111111111,222222222:viewer');

			expect(roles.get('111111111')).toBe('admin');
			expect(roles.get('222222222')).toBe('viewer');
		});

		it('fails closed (no entry at all, not even viewer) for an unrecognized role string', () => {
			const roles = parseUserRoles('444444444:bogus');

			expect(roles.has('444444444')).toBe(false);
			expect(roles.get('444444444')).toBeUndefined();
		});

		it('ignores empty segments produced by stray commas/whitespace', () => {
			const roles = parseUserRoles(' 111111111:admin , , 222222222:viewer ');

			expect(roles.get('111111111')).toBe('admin');
			expect(roles.get('222222222')).toBe('viewer');
			expect(roles.size).toBe(2);
		});

		it('returns an empty map for an empty string', () => {
			expect(parseUserRoles('').size).toBe(0);
		});
	});

	describe('hasRole', () => {
		it.each<[Role, Role]>([
			['viewer', 'viewer'],
			['editor', 'viewer'],
			['editor', 'editor'],
			['admin', 'viewer'],
			['admin', 'editor'],
			['admin', 'admin'],
		])('%s satisfies a required role of %s', (userRole, required) => {
			expect(hasRole(userRole, required)).toBe(true);
		});

		it.each<[Role, Role]>([
			['viewer', 'editor'],
			['viewer', 'admin'],
			['editor', 'admin'],
		])('%s does NOT satisfy a required role of %s', (userRole, required) => {
			expect(hasRole(userRole, required)).toBe(false);
		});
	});
});
