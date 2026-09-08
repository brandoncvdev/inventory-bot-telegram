import { columnLetter, quoteSheetName, rangeOf, type DomainConfig } from './domains';

export interface FoundRow {
	rowNumber: number;
	row: string[];
}

export interface CellUpdate {
	fieldId: string;
	value: string;
}

export async function fetchRows(
	accessToken: string,
	sheetId: string,
	domain: DomainConfig,
): Promise<{ header: string[]; rows: string[][] }> {
	const range = encodeURIComponent(rangeOf(domain));
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values?: string[][] };
	const values = data.values || [];
	const [header = [], ...rows] = values;
	return { header, rows };
}

export async function findRowByKey(accessToken: string, sheetId: string, domain: DomainConfig, key: string): Promise<FoundRow | null> {
	const { rows } = await fetchRows(accessToken, sheetId, domain);
	const dataIndex = rows.findIndex((row) => row[0] === key);
	if (dataIndex === -1) return null;
	return { rowNumber: dataIndex + 2, row: rows[dataIndex] };
}

export async function findRowsByField(
	accessToken: string,
	sheetId: string,
	domain: DomainConfig,
	fieldId: string,
	query: string,
): Promise<FoundRow[]> {
	const fieldIndex = domain.fields.findIndex((f) => f.id === fieldId);
	if (fieldIndex === -1) return [];

	const { rows } = await fetchRows(accessToken, sheetId, domain);
	const needle = query.trim().toLowerCase();

	return rows
		.map((row, index) => ({ rowNumber: index + 2, row }))
		.filter(({ row }) => (row[fieldIndex] ?? '').toLowerCase().includes(needle));
}

export async function updateCells(
	accessToken: string,
	sheetId: string,
	domain: DomainConfig,
	rowNumber: number,
	updates: CellUpdate[],
): Promise<void> {
	const { header } = await fetchRows(accessToken, sheetId, domain);
	const expectedHeaders = domain.fields.map((f) => f.sheetHeader);
	// Real Sheet headers vary in casing/whitespace across tabs and over time as
	// people edit them by hand; normalize before comparing so this still catches
	// genuine schema drift (renamed/reordered columns) without being brittle
	// about formatting that carries no semantic meaning.
	const normalize = (text: string) => text.trim().toUpperCase();
	const headerMatches = expectedHeaders.every((expected, index) => normalize(header[index] ?? '') === normalize(expected));
	if (!headerMatches) {
		throw new Error(
			`Sheets header mismatch for domain "${domain.id}": expected ${JSON.stringify(expectedHeaders)}, got ${JSON.stringify(header)}`,
		);
	}

	const data = updates.map(({ fieldId, value }) => {
		const fieldIndex = domain.fields.findIndex((f) => f.id === fieldId);
		if (fieldIndex === -1) throw new Error(`Unknown field "${fieldId}" for domain "${domain.id}"`);
		const range = `${quoteSheetName(domain.tab)}!${columnLetter(fieldIndex)}${rowNumber}`;
		return { range, values: [[value]] };
	});

	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
	});
	if (!res.ok) throw new Error(`Sheets update failed: ${await res.text()}`);
}
