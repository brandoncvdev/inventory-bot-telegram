// Deployment-level settings that come from optional Worker vars (see
// README "Variables opcionales"). Both fall back to the values the bot always
// used, so a deployment with no configuration behaves exactly as before.

export const DEFAULT_TIMEZONE = 'America/Mexico_City';
export const DEFAULT_LOW_TONER_THRESHOLD = 20;

/** `raw` when it is a time zone the runtime's Intl knows (e.g.
 * "America/Bogota"), otherwise DEFAULT_TIMEZONE -- an unset, blank or
 * misspelled TIMEZONE must never break date stamping. */
export function resolveTimezone(raw: string | undefined): string {
	const candidate = raw?.trim();
	if (!candidate) return DEFAULT_TIMEZONE;
	try {
		new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
		return candidate;
	} catch {
		return DEFAULT_TIMEZONE;
	}
}

/** `raw` as a whole percentage from 0 to 100 (e.g. "15"), otherwise
 * DEFAULT_LOW_TONER_THRESHOLD -- anything else (blank, "abc", "-5", "150",
 * "12.5") is treated as a typo, not as a new threshold. */
export function resolveLowTonerThreshold(raw: string | undefined): number {
	const candidate = raw?.trim() ?? '';
	if (!/^\d{1,3}$/.test(candidate)) return DEFAULT_LOW_TONER_THRESHOLD;
	const value = Number(candidate);
	return value <= 100 ? value : DEFAULT_LOW_TONER_THRESHOLD;
}

// The helper modules (audit, toner, stock, reportes) stamp dates without
// access to `env`, so the resolved time zone lives here. index.ts's fetch
// handler calls configureTimezone(env.TIMEZONE) on every request; Worker vars
// are fixed per deployment, so every request in an isolate sets the same value.
let currentTimezone = DEFAULT_TIMEZONE;

export function configureTimezone(raw: string | undefined): void {
	currentTimezone = resolveTimezone(raw);
}

export function getTimezone(): string {
	return currentTimezone;
}

/** "YYYY-MM-DD" in the configured time zone. */
export function todayInTimezone(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: currentTimezone }).format(new Date());
}

/** "YYYY-MM-DD HH:mm" in the configured time zone -- the audit log needs more
 * than todayInTimezone()'s day granularity. */
export function nowInTimezone(): string {
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: currentTimezone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hour12: false,
	}).formatToParts(new Date());

	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
	return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
