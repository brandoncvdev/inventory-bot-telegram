/**
 * Bot API's optional button color (InlineKeyboardButton.style): "primary"
 * (blue), "success" (green) or "danger" (red). Clients that predate it just
 * ignore the field and render their default style, so it's safe to send.
 */
export type ButtonStyle = 'primary' | 'success' | 'danger';

export interface InlineKeyboardButton {
	text: string;
	callback_data: string;
	style?: ButtonStyle;
}

export interface InlineKeyboardMarkup {
	inline_keyboard: InlineKeyboardButton[][];
}

export interface ForceReplyMarkup {
	force_reply: true;
}

export type ReplyMarkup = InlineKeyboardMarkup | ForceReplyMarkup;

export function button(text: string, callback_data: string, style?: ButtonStyle): InlineKeyboardButton {
	// Omit the key entirely when unstyled (rather than sending style: undefined)
	// so every existing button's payload stays byte-for-byte what it was.
	return style ? { text, callback_data, style } : { text, callback_data };
}

export function keyboard(rows: InlineKeyboardButton[][]): InlineKeyboardMarkup {
	return { inline_keyboard: rows };
}

const CB_MAX_BYTES = 64;

/**
 * Encodes an ordered list of parts into a Telegram `callback_data` string.
 * Escapes literal ':' and '\' inside each part so decoding can unambiguously
 * split on unescaped ':' separators. Throws if the encoded payload exceeds
 * the 64-byte limit Telegram enforces on callback_data.
 */
export function encodeCb(parts: string[]): string {
	const encoded = parts.map((part) => part.replace(/\\/g, '\\\\').replace(/:/g, '\\:')).join(':');

	const byteLength = new TextEncoder().encode(encoded).length;
	if (byteLength > CB_MAX_BYTES) {
		throw new Error(`callback_data exceeds ${CB_MAX_BYTES} bytes (got ${byteLength}): ${encoded}`);
	}

	return encoded;
}

export function decodeCb(data: string): string[] {
	const parts: string[] = [];
	let current = '';

	for (let i = 0; i < data.length; i++) {
		const char = data[i];
		if (char === '\\' && i + 1 < data.length) {
			current += data[i + 1];
			i++;
		} else if (char === ':') {
			parts.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	parts.push(current);

	return parts;
}

async function callTelegramApi(botToken: string, method: string, body: Record<string, unknown>): Promise<Response> {
	return fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
}

export async function sendMessage(
	botToken: string,
	chatId: number,
	text: string,
	extra?: { reply_markup?: ReplyMarkup; parse_mode?: 'HTML' },
): Promise<Response> {
	return callTelegramApi(botToken, 'sendMessage', { chat_id: chatId, text, ...extra });
}

export async function editMessageText(
	botToken: string,
	chatId: number,
	messageId: number,
	text: string,
	extra?: { reply_markup?: ReplyMarkup; parse_mode?: 'HTML' },
): Promise<Response> {
	return callTelegramApi(botToken, 'editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra });
}

/**
 * Encodes `text` as UTF-16LE with a leading BOM (FF FE). Chosen over plain
 * UTF-8(+BOM) for sendDocument's CSV attachments because Excel/Numbers on
 * some platforms/versions still mis-detect a UTF-8 BOM and render accented
 * characters (á, é, ñ, ...) as mojibake, whereas a UTF-16 BOM is reliably
 * auto-detected across Excel/Numbers regardless of platform or version --
 * a long-standing, well-documented quirk, not something specific to this
 * bot. charCodeAt already returns UTF-16 code units, so this is a direct
 * byte-order write, no surrogate-pair handling needed.
 */
function encodeUtf16LeWithBom(text: string): Uint8Array {
	const bytes = new Uint8Array(2 + text.length * 2);
	bytes[0] = 0xff;
	bytes[1] = 0xfe;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		bytes[2 + i * 2] = code & 0xff;
		bytes[2 + i * 2 + 1] = (code >> 8) & 0xff;
	}
	return bytes;
}

/**
 * Uploads a small in-memory file (e.g. a generated CSV report) as a
 * document. Unlike every other call in this file, sendDocument can't be
 * plain JSON -- Telegram's multipart upload requires an actual multipart/
 * form-data body, so this builds its own FormData/Blob instead of going
 * through callTelegramApi. `content` is always UTF-16LE+BOM-encoded (see
 * encodeUtf16LeWithBom) -- the only caller today is a CSV report meant to
 * be opened in Excel/Numbers.
 */
export async function sendDocument(
	botToken: string,
	chatId: number,
	filename: string,
	content: string,
	options?: { caption?: string; mimeType?: string },
): Promise<Response> {
	const form = new FormData();
	form.append('chat_id', String(chatId));
	if (options?.caption) form.append('caption', options.caption);
	form.append('document', new Blob([encodeUtf16LeWithBom(content)], { type: options?.mimeType ?? 'text/csv' }), filename);

	return fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, { method: 'POST', body: form });
}

export async function answerCallbackQuery(
	botToken: string,
	callbackQueryId: string,
	options?: { text?: string; show_alert?: boolean },
): Promise<Response> {
	return callTelegramApi(botToken, 'answerCallbackQuery', { callback_query_id: callbackQueryId, ...options });
}
