const SHEET_TAB = 'Control QR';

export async function findRowBySku(accessToken: string, sheetId: string, sku: string) {
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${SHEET_TAB}!A:F`, {
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	const data = (await res.json()) as { values: string[][] };
	const rows = data.values || [];
	const rowIndex = rows.findIndex((row) => row[0] === sku);
	if (rowIndex === -1) return null;
	return { rowNumber: rowIndex + 1, row: rows[rowIndex] };
}

export async function updateCell(accessToken: string, sheetId: string, rowNumber: number, column: string, value: string) {
	const range = `${SHEET_TAB}!${column}${rowNumber}`;
	const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?valueInputOption=USER_ENTERED`, {
		method: 'PUT',
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ range, values: [[value]] }),
	});
	if (!res.ok) throw new Error(`Sheets update failed: ${await res.text()}`);
}
