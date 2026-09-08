import { getGoogleAccessToken } from './google-auth';
import { findRowByKey, updateCells } from './sheets';
import { ALIASES, aliasFor, DOMAINS, resolveAlias, type ActionId, type DomainConfig } from './domains';
import { sendMessage } from './telegram';

export interface Env {
	GOOGLE_CLIENT_EMAIL: string;
	GOOGLE_PRIVATE_KEY: string;
	TELEGRAM_BOT_TOKEN: string;
	ALLOWED_USER_IDS: string;
	WEBHOOK_SECRET: string;
	SHEET_ID: string;
}

const DEPRECATION_NOTICE = 'Ese comando ya no existe. Usa /ce <no-control> o abre /menu.';

const ACTION_LABELS: Record<ActionId, string> = {
	consultar: 'Consultar',
	editar: 'Editar',
	listar: 'Listar',
};

function helpText(): string {
	const lines = ['Comandos disponibles:'];
	for (const alias of ALIASES) {
		const route = resolveAlias(alias)!;
		lines.push(`${alias} — ${ACTION_LABELS[route.action]} ${route.domain.label.toLowerCase()}`);
	}
	lines.push('/menu — abre el menú de selección.');
	return lines.join('\n');
}

function menuText(): string {
	const lines = ['Elige un tipo de registro:'];
	for (const domain of Object.values(DOMAINS)) {
		lines.push(
			`${domain.label}: consultar ${aliasFor('consultar', domain.id)} · editar ${aliasFor('editar', domain.id)} · listar ${aliasFor('listar', domain.id)}`,
		);
	}
	return lines.join('\n');
}

function notFoundText(domain: DomainConfig, key: string): string {
	return `No encontré ${domain.label.toLowerCase()} con clave "${key}".`;
}

async function handleConsultar(env: Env, chatId: number, domain: DomainConfig, key: string | undefined) {
	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('consultar', domain.id)} <clave>.`);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, key);

	if (!found) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key));
		return;
	}

	const text = domain.fields.map((field, index) => `${field.label}: ${found.row[index]}`).join('\n');
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text);
}

async function handleEditar(env: Env, chatId: number, domain: DomainConfig, parts: string[]) {
	const editableFieldIds = domain.fields.filter((f) => f.editable).map((f) => f.id);

	if (parts.length < 4) {
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`Uso: ${aliasFor('editar', domain.id)} <clave> <campo> <valor>. Campos: ${editableFieldIds.join(', ')}.`,
		);
		return;
	}

	const [, key, campo, ...valorParts] = parts;
	const valor = valorParts.join(' ');
	const fieldId = campo.toLowerCase();

	if (!editableFieldIds.includes(fieldId)) {
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`Campo "${campo}" no reconocido para ${domain.label}. Usa: ${editableFieldIds.join(', ')}.`,
		);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, key);

	if (!found) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key));
		return;
	}

	await updateCells(accessToken, env.SHEET_ID, domain, found.rowNumber, [{ fieldId, value: valor }]);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Actualicé ${campo} de ${key} a "${valor}".`);
}

// TODO(PR3): replace this placeholder with real pagination (10 rows/page,
// inline keyboard navigation, row tap opens consultar card) per design D-listar.
async function handleListar(env: Env, chatId: number, domain: DomainConfig) {
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Listado de ${domain.label} disponible próximamente. Usa /menu para más opciones.`);
}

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
			if (command === '/menu') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, menuText());
			} else if (command === '/consultar' || command === '/editar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, DEPRECATION_NOTICE);
			} else {
				const route = resolveAlias(command);
				if (!route) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, helpText());
				} else if (route.action === 'consultar') {
					await handleConsultar(env, chatId, route.domain, parts[1]);
				} else if (route.action === 'editar') {
					await handleEditar(env, chatId, route.domain, parts);
				} else {
					await handleListar(env, chatId, route.domain);
				}
			}
		} catch (err) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Ocurrió un error procesando tu solicitud.');
			console.error(err);
		}

		return new Response('ok');
	},
};
