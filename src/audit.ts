import { quoteSheetName } from './domains';

const AUDIT_SHEET_TITLE = 'Auditoría';
const AUDIT_HEADER = ['FECHA', 'USUARIO', 'ACCION', 'DOMINIO', 'CLAVE', 'DETALLE'];
const AUDIT_RANGE = `${quoteSheetName(AUDIT_SHEET_TITLE)}!A:F`;

export interface AuditLogEntry {
	userId: string;
	userLabel: string;
	action: 'crear' | 'editar' | 'borrar';
	domain: string;
	key: string;
	detail: string;
}

/** "YYYY-MM-DD HH:mm" in America/Mexico_City -- an audit log needs more than
 * the day-granularity of index.ts's todayInMexicoCity(), so this is a small
 * new helper rather than reusing that one as-is. */
export function nowInMexicoCity(): string {
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'America/Mexico_City',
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

/**
 * Confirms the "Auditoría" tab exists in the spreadsheet, creating it
 * (structure, not just a header cell) if it doesn't. Idempotent and cheap to
 * call before every log: the existence check is a single metadata-only fetch
 * (sheet titles, not rows -- same shape as sheets.ts's getSheetNumericId), so
 * calling this on every logAction costs one extra lightweight request, not a
 * full-sheet read.
 */
export async function ensureAuditSheet(accessToken: string, sheetId: string): Promise<void> {
	const fields = encodeURIComponent('sheets.properties(sheetId,title)');
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=${fields}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { sheets?: { properties: { sheetId: number; title: string } }[] };
	const exists = data.sheets?.some((sheet) => sheet.properties.title === AUDIT_SHEET_TITLE);
	if (exists) return;

	const batchRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ requests: [{ addSheet: { properties: { title: AUDIT_SHEET_TITLE } } }] }),
	});
	if (!batchRes.ok) throw new Error(`Failed to create "${AUDIT_SHEET_TITLE}" sheet: ${await batchRes.text()}`);

	const headerRange = `${quoteSheetName(AUDIT_SHEET_TITLE)}!A1:F1`;
	const valuesRes = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(headerRange)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ range: headerRange, values: [AUDIT_HEADER] }),
		},
	);
	if (!valuesRes.ok) throw new Error(`Failed to write "${AUDIT_SHEET_TITLE}" header: ${await valuesRes.text()}`);
}

/**
 * Appends one audit row for a confirmed crear/editar/borrar action.
 *
 * A logging failure must never leave the user unsure whether their edit,
 * create, or delete actually went through -- by the time this is called the
 * real Sheets write has already succeeded, so this swallows any error
 * (ensureAuditSheet failing, or the append itself failing) and reports it via
 * console.error rather than throwing. Callers always await this after the
 * real write and never need a try/catch of their own around it.
 */
export async function logAction(accessToken: string, sheetId: string, entry: AuditLogEntry): Promise<void> {
	try {
		await ensureAuditSheet(accessToken, sheetId);

		const row = [nowInMexicoCity(), entry.userLabel, entry.action, entry.domain, entry.key, entry.detail];
		const res = await fetch(
			`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(AUDIT_RANGE)}:append?valueInputOption=USER_ENTERED`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${accessToken}`,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ values: [row] }),
			},
		);
		if (!res.ok) throw new Error(`Failed to append audit row: ${await res.text()}`);
	} catch (err) {
		console.error('Failed to log audit action:', err);
	}
}
