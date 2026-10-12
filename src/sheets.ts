import { columnLetter, keyIndexOf, quoteSheetName, rangeOf, type DomainConfig } from './domains';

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
	// Real cells sometimes carry a stray leading/trailing space from manual
	// entry; trim both sides so that doesn't silently break an otherwise-exact
	// match (same reasoning as the header-comparison tolerance in updateCells).
	const needle = key.trim();
	const keyIndex = keyIndexOf(domain);
	const dataIndex = rows.findIndex((row) => (row[keyIndex] ?? '').trim() === needle);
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

/**
 * Temporary admin utility: confirms the live header cell for a field matches
 * the configured schema and writes it if missing/different. Read-only when it
 * already matches. TODO: remove once the real Servidores header is confirmed.
 */
export async function ensureHeader(
	accessToken: string,
	sheetId: string,
	domain: DomainConfig,
	fieldId: string,
): Promise<{ before: string | undefined; wrote: boolean }> {
	const fieldIndex = domain.fields.findIndex((f) => f.id === fieldId);
	if (fieldIndex === -1) throw new Error(`Unknown field "${fieldId}" for domain "${domain.id}"`);

	const { header } = await fetchRows(accessToken, sheetId, domain);
	const expected = domain.fields[fieldIndex].sheetHeader;
	const current = header[fieldIndex];
	const normalize = (text: string) => text.trim().toUpperCase();

	if (normalize(current ?? '') === normalize(expected)) {
		return { before: current, wrote: false };
	}

	const range = `${quoteSheetName(domain.tab)}!${columnLetter(fieldIndex)}1`;
	const res = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ range, values: [[expected]] }),
		},
	);
	if (!res.ok) throw new Error(`Failed to write header: ${await res.text()}`);

	return { before: current, wrote: true };
}

/**
 * Resolves a tab's numeric sheetId (distinct from the spreadsheet id), needed
 * for structural batchUpdate requests (insertDimension/deleteDimension),
 * which address sheets by numeric id rather than title.
 */
export async function getSheetNumericId(accessToken: string, sheetId: string, tabName: string): Promise<number> {
	const fields = encodeURIComponent('sheets.properties(sheetId,title)');
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=${fields}`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { sheets?: { properties: { sheetId: number; title: string } }[] };
	const sheet = data.sheets?.find((s) => s.properties.title === tabName);
	if (!sheet) throw new Error(`Sheet tab "${tabName}" not found in spreadsheet ${sheetId}`);

	return sheet.properties.sheetId;
}

/**
 * Inserts a blank row at `rowNumber` (1-indexed, header is row 1) via the
 * Sheets API's structural batchUpdate insertDimension request -- shifting
 * every row at/after it down by one -- then writes `values` into it.
 */
export async function insertRow(
	accessToken: string,
	sheetId: string,
	domain: DomainConfig,
	rowNumber: number,
	values: string[],
): Promise<void> {
	const numericSheetId = await getSheetNumericId(accessToken, sheetId, domain.tab);
	const startIndex = rowNumber - 1;

	const batchRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			requests: [
				{
					insertDimension: {
						range: { sheetId: numericSheetId, dimension: 'ROWS', startIndex, endIndex: startIndex + 1 },
						inheritFromBefore: false,
					},
				},
			],
		}),
	});
	if (!batchRes.ok) throw new Error(`Failed to insert row: ${await batchRes.text()}`);

	const lastColumn = columnLetter(domain.fields.length - 1);
	const range = `${quoteSheetName(domain.tab)}!A${rowNumber}:${lastColumn}${rowNumber}`;
	const valuesRes = await fetch(
		`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
		{
			method: 'PUT',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ range, values: [values] }),
		},
	);
	if (!valuesRes.ok) throw new Error(`Failed to write inserted row: ${await valuesRes.text()}`);
}

/**
 * Deletes the row at `rowNumber` (1-indexed, header is row 1) via the Sheets
 * API's structural batchUpdate deleteDimension request -- shifting every row
 * below it up by one.
 */
export async function deleteRow(accessToken: string, sheetId: string, domain: DomainConfig, rowNumber: number): Promise<void> {
	const numericSheetId = await getSheetNumericId(accessToken, sheetId, domain.tab);
	const startIndex = rowNumber - 1;

	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			requests: [
				{
					deleteDimension: {
						range: { sheetId: numericSheetId, dimension: 'ROWS', startIndex, endIndex: startIndex + 1 },
					},
				},
			],
		}),
	});
	if (!res.ok) throw new Error(`Failed to delete row: ${await res.text()}`);
}

export async function updateCells(
	accessToken: string,
	sheetId: string,
	domain: DomainConfig,
	rowNumber: number,
	updates: CellUpdate[],
): Promise<void> {
	const { header } = await fetchRows(accessToken, sheetId, domain);
	// View-only extra columns (FieldDef.extra) are never written here, so a
	// hand-edited header among them shouldn't block editing the core fields.
	// Positions are still safe: the core fields come first (A..), so drift in
	// them -- the thing this check exists to catch -- is still caught.
	const expectedHeaders = domain.fields.filter((f) => !f.extra).map((f) => f.sheetHeader);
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
