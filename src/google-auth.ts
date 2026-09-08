export async function getGoogleAccessToken(clientEmail: string, privateKeyRaw: string): Promise<string> {
	const privateKeyPem = privateKeyRaw.replace(/\\n/g, '\n');
	const key = await importPrivateKey(privateKeyPem);

	const now = Math.floor(Date.now() / 1000);
	const header = { alg: 'RS256', typ: 'JWT' };
	const claimSet = {
		iss: clientEmail,
		scope: 'https://www.googleapis.com/auth/spreadsheets',
		aud: 'https://oauth2.googleapis.com/token',
		exp: now + 3600,
		iat: now,
	};

	const encodedHeader = base64url(JSON.stringify(header));
	const encodedClaimSet = base64url(JSON.stringify(claimSet));
	const unsignedToken = `${encodedHeader}.${encodedClaimSet}`;

	const signature = await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, key, new TextEncoder().encode(unsignedToken));

	const jwt = `${unsignedToken}.${base64urlFromBuffer(signature)}`;

	const res = await fetch('https://oauth2.googleapis.com/token', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
			assertion: jwt,
		}),
	});

	if (!res.ok) {
		throw new Error(`Google auth failed: ${await res.text()}`);
	}

	const data = (await res.json()) as { access_token: string };
	return data.access_token;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
	const pemBody = pem.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s/g, '');
	const binaryDer = Uint8Array.from(atob(pemBody), (c) => c.charCodeAt(0));

	return crypto.subtle.importKey('pkcs8', binaryDer, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

function base64url(str: string): string {
	return base64urlFromBuffer(new TextEncoder().encode(str));
}

function base64urlFromBuffer(buf: ArrayBuffer | Uint8Array): string {
	const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
	let binary = '';
	bytes.forEach((b) => (binary += String.fromCharCode(b)));
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
