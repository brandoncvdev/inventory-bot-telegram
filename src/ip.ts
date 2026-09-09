/**
 * Pure IPv4 helpers backing the ip-libre "Crear" flow: shape validation and
 * numeric (not lexicographic) ordering, so the sheet can be kept sorted
 * ascending by address.
 */

const OCTET_PATTERN = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isValidIpv4(value: string): boolean {
	const octets = value.split('.');
	return octets.length === 4 && octets.every((octet) => OCTET_PATTERN.test(octet));
}

function toComparable(ip: string): number {
	return ip
		.split('.')
		.map(Number)
		.reduce((acc, octet) => acc * 256 + octet, 0);
}

/** Ascending numeric comparator, suitable for Array.prototype.sort. */
export function compareIpv4(a: string, b: string): number {
	return toComparable(a) - toComparable(b);
}

/**
 * Returns the 0-based index at which `newIp` should be inserted into
 * `sortedIps` (assumed already ascending) to keep it in ascending order.
 */
export function findInsertionIndex(sortedIps: string[], newIp: string): number {
	const index = sortedIps.findIndex((ip) => compareIpv4(newIp, ip) < 0);
	return index === -1 ? sortedIps.length : index;
}
