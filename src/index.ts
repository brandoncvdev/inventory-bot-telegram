import { getGoogleAccessToken } from './google-auth';
import { findRowBySku, updateCell } from './sheets';

export interface Env {
	GOOGLE_CLIENT_EMAIL: string;
	GOOGLE_PRIVATE_KEY: string;
	TELEGRAM_BOT_TOKEN: string;
	ALLOWED_USER_IDS: string;
	WEBHOOK_SECRET: string;
	SHEET_ID: string;
}

const FIELD_TO_COLUMN: Record<string, string> = {
	usuario: 'B',
	ip: 'C',
	hostname: 'D',
	direccion: 'E',
	subdireccion: 'F',
};

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
			return new Response('Unauthorized', { status: 401 });
		}

		const update = (await request.json()) as any;
		const message = update.message;
		if (!message?.text) return new Response('ok');

		const userId = String(message.from.id);
		const chatId = message.chat.id;
		const allowedIds = env.ALLOWED_USER_IDS.split(',');

		if (!allowedIds.includes(userId)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'No tienes permiso para usar este bot.');
			return new Response('ok');
		}

		const parts = message.text.trim().split(' ');
		const command = parts[0];

		try {
			const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);

			if (command === '/consultar' && parts[1]) {
				const found = await findRowBySku(accessToken, env.SHEET_ID, parts[1]);
				if (!found) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré el control ${parts[1]}.`);
				} else {
					const [noControl, usuario, ip, hostname, direccion, subdireccion] = found.row;
					await sendMessage(
						env.TELEGRAM_BOT_TOKEN,
						chatId,
						`No. Control: ${noControl}\nUsuario: ${usuario}\nIP: ${ip}\nHostname: ${hostname}\nDirección: ${direccion}\nSubdirección: ${subdireccion}`,
					);
				}
			} else if (command === '/editar' && parts.length >= 4) {
				const [, sku, campo, ...valorParts] = parts;
				const valor = valorParts.join(' ');
				const column = FIELD_TO_COLUMN[campo.toLowerCase()];

				if (!column) {
					await sendMessage(
						env.TELEGRAM_BOT_TOKEN,
						chatId,
						`Campo "${campo}" no reconocido. Usa: usuario, ip, hostname, direccion, subdireccion.`,
					);
				} else {
					const found = await findRowBySku(accessToken, env.SHEET_ID, sku);
					if (!found) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré el SKU ${sku}.`);
					} else {
						await updateCell(accessToken, env.SHEET_ID, found.rowNumber, column, valor);
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Actualicé ${campo} de ${sku} a "${valor}".`);
					}
				}
			} else {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Comandos disponibles:\n/consultar SKU\n/editar SKU campo valor');
			}
		} catch (err) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Ocurrió un error procesando tu solicitud.');
			console.error(err);
		}

		return new Response('ok');
	},
};

async function sendMessage(botToken: string, chatId: number, text: string) {
	await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ chat_id: chatId, text }),
	});
}
