import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerCallbackQuery, decodeCb, editMessageText, encodeCb, sendDocument, sendMessage } from '../src/telegram';

function jsonResponse(body: unknown, ok = true) {
	return {
		ok,
		json: async () => body,
		text: async () => JSON.stringify(body),
	} as Response;
}

describe('telegram.ts', () => {
	describe('callback_data codec', () => {
		it('round-trips simple parts through encodeCb/decodeCb', () => {
			const encoded = encodeCb(['f', 's', '10.0.0.1', 'notas']);

			expect(encoded).toBe('f:s:10.0.0.1:notas');
			expect(decodeCb(encoded)).toEqual(['f', 's', '10.0.0.1', 'notas']);
		});

		it('escapes a literal ":" inside a part and round-trips it back to the original value', () => {
			const encoded = encodeCb(['c', 's', '10:0:0:1']);

			expect(decodeCb(encoded)).toEqual(['c', 's', '10:0:0:1']);
		});

		it('throws when the encoded payload exceeds 64 bytes', () => {
			const longKey = 'x'.repeat(64);

			expect(() => encodeCb(['f', 's', longKey, 'notas'])).toThrow();
		});

		it('accepts a payload at exactly 64 bytes', () => {
			// 'f:s:' + key + ':notas' — pad key so the total is exactly 64 bytes
			const prefix = 'f:s:';
			const suffix = ':notas';
			const key = 'k'.repeat(64 - prefix.length - suffix.length);
			const encoded = encodeCb(['f', 's', key, 'notas']);

			expect(new TextEncoder().encode(encoded)).toHaveLength(64);
			expect(decodeCb(encoded)).toEqual(['f', 's', key, 'notas']);
		});
	});

	describe('sendMessage', () => {
		let fetchSpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('POSTs chat_id and text to the sendMessage endpoint', async () => {
			await sendMessage('bot-token', 42, 'hola');

			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe('https://api.telegram.org/botbot-token/sendMessage');
			expect((init as RequestInit).method).toBe('POST');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body).toEqual({ chat_id: 42, text: 'hola' });
		});

		it('includes reply_markup in the body when a keyboard is passed', async () => {
			const keyboard = { inline_keyboard: [[{ text: 'Equipo', callback_data: 'm:e' }]] };

			await sendMessage('bot-token', 42, 'elige', { reply_markup: keyboard });

			const [, init] = fetchSpy.mock.calls[0];
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body.reply_markup).toEqual(keyboard);
		});
	});

	describe('editMessageText', () => {
		let fetchSpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('POSTs chat_id, message_id and text to the editMessageText endpoint', async () => {
			await editMessageText('bot-token', 42, 99, 'actualizado');

			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe('https://api.telegram.org/botbot-token/editMessageText');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body).toEqual({ chat_id: 42, message_id: 99, text: 'actualizado' });
		});
	});

	describe('sendDocument', () => {
		let fetchSpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('POSTs a multipart/form-data body with chat_id and the file content as "document"', async () => {
			await sendDocument('bot-token', 42, 'informe.csv', 'a,b\n1,2');

			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe('https://api.telegram.org/botbot-token/sendDocument');
			expect((init as RequestInit).method).toBe('POST');
			const form = (init as RequestInit).body as FormData;
			expect(form.get('chat_id')).toBe('42');
			const doc = form.get('document') as File;
			expect(doc.name).toBe('informe.csv');
			// Encoded as UTF-16LE+BOM (see encodeUtf16LeWithBom) -- decode that way
			// rather than doc.text(), which always assumes UTF-8 and would garble it.
			const bytes = new Uint8Array(await doc.arrayBuffer());
			expect(bytes[0]).toBe(0xff);
			expect(bytes[1]).toBe(0xfe);
			// TextDecoder strips the BOM automatically when decoding.
			expect(new TextDecoder('utf-16le').decode(bytes)).toBe('a,b\n1,2');
		});

		it('encodes accented characters (á, é, í, ó, ú, ñ) correctly -- the reason for UTF-16LE over UTF-8', async () => {
			await sendDocument('bot-token', 42, 'informe.csv', 'Ubicación,Informe de tóner,mañana');

			const form = (fetchSpy.mock.calls[0][1] as RequestInit).body as FormData;
			const doc = form.get('document') as File;
			const bytes = new Uint8Array(await doc.arrayBuffer());
			expect(new TextDecoder('utf-16le').decode(bytes)).toBe('Ubicación,Informe de tóner,mañana');
		});

		it('includes caption when provided, omits it otherwise', async () => {
			await sendDocument('bot-token', 42, 'informe.csv', 'a,b');

			const formWithoutCaption = (fetchSpy.mock.calls[0][1] as RequestInit).body as FormData;
			expect(formWithoutCaption.get('caption')).toBeNull();

			await sendDocument('bot-token', 42, 'informe.csv', 'a,b', { caption: 'Informe de tóner' });

			const formWithCaption = (fetchSpy.mock.calls[1][1] as RequestInit).body as FormData;
			expect(formWithCaption.get('caption')).toBe('Informe de tóner');
		});
	});

	describe('answerCallbackQuery', () => {
		let fetchSpy: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('POSTs callback_query_id to the answerCallbackQuery endpoint', async () => {
			await answerCallbackQuery('bot-token', 'cbq-1');

			const [url, init] = fetchSpy.mock.calls[0];
			expect(url).toBe('https://api.telegram.org/botbot-token/answerCallbackQuery');
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body).toEqual({ callback_query_id: 'cbq-1' });
		});

		it('includes text and show_alert when provided', async () => {
			await answerCallbackQuery('bot-token', 'cbq-1', { text: 'Error', show_alert: true });

			const [, init] = fetchSpy.mock.calls[0];
			const body = JSON.parse((init as RequestInit).body as string);
			expect(body).toEqual({ callback_query_id: 'cbq-1', text: 'Error', show_alert: true });
		});
	});
});
