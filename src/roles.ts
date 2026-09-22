export type Role = 'viewer' | 'editor' | 'admin';

const ROLE_RANK: Record<Role, number> = { viewer: 0, editor: 1, admin: 2 };

const VALID_ROLES: ReadonlySet<string> = new Set<Role>(['viewer', 'editor', 'admin']);

function isRole(value: string): value is Role {
	return VALID_ROLES.has(value);
}

/**
 * Parses the `ALLOWED_USER_IDS` secret value into a Map from Telegram user id
 * to Role. Two entry shapes are supported, comma-separated:
 *
 *   "111111111:admin"  -- explicit role
 *   "111111111"        -- legacy bare id (pre-roles format)
 *
 * A bare id with no ":role" suffix parses as `admin`. This is a deliberate
 * migration shim: every id already listed in ALLOWED_USER_IDS before roles
 * existed had full access, so treating a bare id as admin means an existing
 * deployment keeps working unchanged the moment this ships -- nobody gets
 * locked out just because the secret hasn't been updated to the new format
 * yet. Operators are expected to migrate to explicit "id:role" entries at
 * their own pace.
 *
 * An entry whose role string is not one of viewer/editor/admin is dropped
 * entirely -- it does NOT get a default role. This fails closed rather than
 * open: a typo or a future role name this code doesn't understand must never
 * silently grant access, so the safest behavior is "no entry at all", which
 * callers treat identically to "this user id was never listed" (NOT_ALLOWED),
 * not as an insufficient-permission case.
 */
export function parseUserRoles(raw: string): Map<string, Role> {
	const roles = new Map<string, Role>();

	for (const segment of raw.split(',')) {
		const trimmed = segment.trim();
		if (!trimmed) continue;

		const separatorIndex = trimmed.indexOf(':');
		if (separatorIndex === -1) {
			// Legacy bare-id format -- see the admin migration-shim note above.
			roles.set(trimmed, 'admin');
			continue;
		}

		const id = trimmed.slice(0, separatorIndex);
		const roleText = trimmed.slice(separatorIndex + 1);
		if (isRole(roleText)) {
			roles.set(id, roleText);
		}
		// else: unrecognized role string -- fail closed, no entry stored at all.
	}

	return roles;
}

/** viewer < editor < admin: each higher role includes every lower role's capabilities. */
export function hasRole(userRole: Role, required: Role): boolean {
	return ROLE_RANK[userRole] >= ROLE_RANK[required];
}
