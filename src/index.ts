import { getGoogleAccessToken } from './google-auth';
import {
	deleteRow,
	ensureHeader,
	fetchRows,
	findRowByKey,
	findRowsByField,
	insertRow,
	updateCells,
	type CellUpdate,
	type FoundRow,
} from './sheets';
import { aliasFor, DOMAINS, domainByLetter, resolveAlias, type ActionId, type DomainConfig } from './domains';
import { findInsertionIndex, isValidIpv4 } from './ip';
import {
	answerCallbackQuery,
	button,
	decodeCb,
	editMessageText,
	encodeCb,
	keyboard,
	sendMessage,
	type InlineKeyboardMarkup,
} from './telegram';
import { clearFlow, getFlow, putFlow, type FlowKind, type FlowState } from './state';

export interface Env {
	GOOGLE_CLIENT_EMAIL: string;
	GOOGLE_PRIVATE_KEY: string;
	TELEGRAM_BOT_TOKEN: string;
	ALLOWED_USER_IDS: string;
	WEBHOOK_SECRET: string;
	SHEET_ID: string;
	FLOW_KV: KVNamespace;
}

const DEPRECATION_NOTICE = 'Ese comando ya no existe. Usa /ce <no-control> o abre /menu.';
const NOT_ALLOWED = 'No tienes permiso para usar este bot.';
const GENERIC_ERROR = 'Ocurrió un error procesando tu solicitud.';
const EDIT_EXPIRED = 'La edición expiró, vuelve a empezar.';
const PAGE_SIZE = 10;
const FLOW_TTL_MS = 5 * 60 * 1000;

type Alert = { text: string; show_alert: true } | undefined;

const ACTION_LABELS: Record<ActionId, string> = {
	consultar: 'Consultar',
	editar: 'Editar',
	listar: 'Listar',
	crear: 'Crear',
};

const MENU_PROMPT = 'Elige un tipo de registro:';

function chunk<T>(items: T[], size: number): T[][] {
	const rows: T[][] = [];
	for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
	return rows;
}

function domainMenuKeyboard(): InlineKeyboardMarkup {
	const buttons = Object.values(DOMAINS).map((d) => button(d.label, encodeCb(['d', d.letter])));
	return keyboard(chunk(buttons, 2));
}

// Appended to end states (a card, a list, a not-found reply) so the user can
// always get back to /menu without retyping it.
function menuButtonRow() {
	return [button('◀ Menú', encodeCb(['m']))];
}

const CANCEL_WORD = 'cancelar';

function isCancelWord(text: string): boolean {
	return text.trim().toLowerCase() === CANCEL_WORD;
}

function actionMenuKeyboard(domain: DomainConfig): InlineKeyboardMarkup {
	const buttons = domain.actions.map((action) => button(ACTION_LABELS[action], encodeCb(['a', aliasFor(action, domain.id)])));
	return keyboard([...chunk(buttons, 2), [button('◀ Menú', encodeCb(['m']))]]);
}

// Consultar can't be answered by a button alone (it needs a key), and typing
// the full alias is exactly what we're trying to avoid — so tapping Consultar
// opens a force_reply prompt, same shape as the guided-edit value step: the
// bot asks, the user just types the number, no /ce required. Telegram's
// editMessageText can't attach a ForceReply (only inline keyboards), so this
// sends a fresh message rather than editing the menu in place.
function consultarPromptText(domain: DomainConfig): string {
	return `Escribe el número de control de ${domain.label.toLowerCase()}:`;
}

const CONSULTAR_PROMPT_DOMAIN: Record<string, DomainConfig> = Object.fromEntries(
	Object.values(DOMAINS).map((d) => [consultarPromptText(d), d]),
);

function fieldPickKeyboard(domain: DomainConfig, key: string): InlineKeyboardMarkup {
	const editableFields = domain.fields.filter((f) => f.editable);
	const fieldRows = editableFields.map((f) => [button(f.label, encodeCb(['f', domain.letter, key, f.id]))]);
	return keyboard([...fieldRows, [button('❌ Cancelar', encodeCb(['x']))]]);
}

function notFoundText(domain: DomainConfig, key: string): string {
	return `No encontré ${domain.label.toLowerCase()} con clave "${key}".`;
}

async function sendConsultarCard(env: Env, chatId: number, domain: DomainConfig, found: FoundRow) {
	const key = found.row[0];
	const text = domain.fields.map((field, index) => `${field.label}: ${found.row[index]}`).join('\n');
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, {
		reply_markup: keyboard([[button('✏️ Editar', encodeCb(['v', domain.letter, key]))], menuButtonRow()]),
	});
}

async function handleConsultar(env: Env, chatId: number, domain: DomainConfig, key: string | undefined) {
	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('consultar', domain.id)} <clave>.`);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, key);

	if (found) {
		await sendConsultarCard(env, chatId, domain, found);
		return;
	}

	if (domain.searchField) {
		const matches = await findRowsByField(accessToken, env.SHEET_ID, domain, domain.searchField, key);

		if (matches.length === 1) {
			await sendConsultarCard(env, chatId, domain, matches[0]);
			return;
		}

		if (matches.length > 1) {
			const rows = matches.map(({ row }) => [button(domain.listLabel(row), encodeCb(['c', domain.letter, row[0]]))]);
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Encontré ${matches.length} coincidencias para "${key}":`, {
				reply_markup: keyboard([...rows, menuButtonRow()]),
			});
			return;
		}
	}

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key), { reply_markup: keyboard([menuButtonRow()]) });
}

async function handleEditar(env: Env, chatId: number, domain: DomainConfig, parts: string[]) {
	const key = parts[1];

	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('editar', domain.id)} <clave>.`);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, key);

	if (!found) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key), { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué campo de ${key} quieres editar?`, {
		reply_markup: fieldPickKeyboard(domain, key),
	});
}

function todayInMexicoCity(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
}

async function extractSentMessageId(response: Response): Promise<number> {
	const body = (await response.json()) as { result?: { message_id?: number } };
	return body.result?.message_id ?? 0;
}

async function handleFieldPick(env: Env, callbackQuery: any, domain: DomainConfig, key: string, fieldId: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const field = domain.fields.find((f) => f.id === fieldId)!;

	// D5/single-active-flow: a second field pick overwrites any pending flow for
	// this user, and says so explicitly. A late reply to the superseded prompt
	// then fails the promptMessageId check in handleFlowReply and is rejected.
	const existing = await getFlow(env.FLOW_KV, userId);
	if (existing) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Cancelé la edición pendiente de ${existing.key}.${existing.fieldId}.`);
	}

	const promptResponse = await sendMessage(
		env.TELEGRAM_BOT_TOKEN,
		chatId,
		`Escribe el nuevo valor para ${field.label} de ${key} (responde a este mensaje).`,
		{ reply_markup: { force_reply: true } },
	);
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'edit',
		domain: domain.id,
		key,
		fieldId,
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

function cancelMessageFor(kind: FlowKind | undefined): string {
	if (kind === 'create') return 'Creación cancelada.';
	if (kind === 'delete') return 'Eliminación cancelada.';
	return 'Edición cancelada.';
}

// Tapping "Crear" (button or /nf) sends a force_reply prompt, same shape as
// the guided-edit value prompt: the bot asks for the new IP, the reply is
// validated (duplicate + IPv4 shape) and then confirmed before any write.
async function handleCrearPrompt(env: Env, userId: string, chatId: number, domain: DomainConfig): Promise<void> {
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Escribe la nueva IP libre:', {
		reply_markup: { force_reply: true },
	});
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'create',
		domain: domain.id,
		key: '',
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

// The candidate IP is stored in flow.value once validated (mirroring what
// flow.value means for an edit flow: "the captured input awaiting confirm").
async function handleCrearReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const candidate = text.trim();
	const domain = DOMAINS['ip-libre'];

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);

	if (rows.some((row) => row[0] === candidate)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `La IP "${candidate}" ya existe en IPs libres.`);
		return;
	}

	if (!isValidIpv4(candidate)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `"${candidate}" no es una IP válida. Escribe una IP en formato IPv4 (ej. 10.0.0.5).`);
		return;
	}

	await putFlow(env.FLOW_KV, userId, { ...flow, value: candidate });

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Agregar "${candidate}" a IPs libres?`, {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

async function handleFlowReply(env: Env, userId: string, chatId: number, message: any): Promise<void> {
	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, EDIT_EXPIRED);
		return;
	}
	if (flow.promptMessageId !== message.reply_to_message.message_id) {
		// A reply to a superseded/unrelated prompt — ignored, no write, no reply.
		return;
	}

	if (isCancelWord(message.text as string)) {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, cancelMessageFor(flow.kind));
		return;
	}

	if (flow.kind === 'create') {
		await handleCrearReply(env, userId, chatId, flow, message.text as string);
		return;
	}

	const domain = DOMAINS[flow.domain];
	const field = domain.fields.find((f) => f.id === flow.fieldId)!;
	const newValue = message.text as string;

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, flow.key);
	const currentValue = found ? (found.row[domain.fields.indexOf(field)] ?? '') : '';

	await putFlow(env.FLOW_KV, userId, { ...flow, value: newValue });

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `${field.label}: ${currentValue || '(vacío)'} → ${newValue}`, {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

async function handleConfirmCreate(env: Env, userId: string, chatId: number, flow: FlowState): Promise<Alert> {
	const domain = DOMAINS['ip-libre'];
	const newIp = flow.value!;

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);
	const insertionIndex = findInsertionIndex(
		rows.map((row) => row[0]),
		newIp,
	);
	const rowNumber = insertionIndex + 2; // +1 for the header row, +1 for 1-indexing.

	await insertRow(accessToken, env.SHEET_ID, domain, rowNumber, [newIp, todayInMexicoCity()]);
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Agregué "${newIp}" a IPs libres.`);
	return undefined;
}

async function handleConfirmDelete(env: Env, userId: string, chatId: number, flow: FlowState): Promise<Alert> {
	const domain = DOMAINS[flow.domain];
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	// Never trust a rowNumber cached from the Borrar tap: re-resolve the row by
	// key here, right before deleting (same D5 principle as edit's confirm).
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, flow.key);
	if (!found) {
		await clearFlow(env.FLOW_KV, userId);
		return { text: notFoundText(domain, flow.key), show_alert: true };
	}

	await deleteRow(accessToken, env.SHEET_ID, domain, found.rowNumber);
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Borré "${flow.key}" de IPs libres.`);
	return undefined;
}

async function handleConfirmFlow(env: Env, callbackQuery: any): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;

	const flow = await getFlow(env.FLOW_KV, userId);
	// A delete flow has no value-capture step -- Confirmar is offered right
	// after the Borrar tap -- so only edit/create require flow.value to be set.
	if (!flow || (flow.kind !== 'delete' && flow.value === undefined)) {
		return { text: EDIT_EXPIRED, show_alert: true };
	}

	if (flow.kind === 'create') {
		return handleConfirmCreate(env, userId, chatId, flow);
	}
	if (flow.kind === 'delete') {
		return handleConfirmDelete(env, userId, chatId, flow);
	}

	const domain = DOMAINS[flow.domain];
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	// Never trust a rowNumber cached from the field-pick step (D5): re-resolve
	// the row by key here, right before writing.
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, flow.key);
	if (!found) {
		await clearFlow(env.FLOW_KV, userId);
		return { text: notFoundText(domain, flow.key), show_alert: true };
	}

	const field = domain.fields.find((f) => f.id === flow.fieldId)!;
	const updates: CellUpdate[] = [{ fieldId: flow.fieldId!, value: flow.value! }];
	if (domain.autoStamp && domain.autoStamp.fieldId !== flow.fieldId) {
		updates.push({ fieldId: domain.autoStamp.fieldId, value: todayInMexicoCity() });
	}

	await updateCells(accessToken, env.SHEET_ID, domain, found.rowNumber, updates);
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Actualicé ${field.label} de ${flow.key} a "${flow.value}".`);
	return undefined;
}

async function handleCancelFlow(env: Env, callbackQuery: any): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, cancelMessageFor(flow?.kind));
}

async function buildListarPage(env: Env, domain: DomainConfig, page: number): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);
	const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
	const currentPage = Math.min(Math.max(page, 1), totalPages);
	const start = (currentPage - 1) * PAGE_SIZE;
	const pageRows = rows.slice(start, start + PAGE_SIZE);

	const text =
		pageRows.length > 0 ? `${domain.label} — página ${currentPage} de ${totalPages}` : `No hay registros de ${domain.label.toLowerCase()}.`;

	const rowButtons = pageRows.map((row) => [button(domain.listLabel(row), encodeCb(['c', domain.letter, row[0]]))]);

	// No page-indicator button here: "página X de Y" already lives in the
	// message text above, so the nav row is icon-only and never gets crowded
	// even with all 4 buttons showing.
	const navRow = [];
	// ⏮/⏭ only add value once ◀/▶ alone would take more than one tap to reach
	// the first/last page — otherwise they'd just duplicate ◀/▶.
	if (currentPage > 2) navRow.push(button('⏮', encodeCb(['l', domain.letter, '1'])));
	if (currentPage > 1) navRow.push(button('◀', encodeCb(['l', domain.letter, String(currentPage - 1)])));
	if (currentPage < totalPages) navRow.push(button('▶', encodeCb(['l', domain.letter, String(currentPage + 1)])));
	if (currentPage < totalPages - 1) navRow.push(button('⏭', encodeCb(['l', domain.letter, String(totalPages)])));

	return { text, markup: keyboard([...rowButtons, ...(navRow.length > 0 ? [navRow] : []), menuButtonRow()]) };
}

async function handleListar(env: Env, chatId: number, domain: DomainConfig) {
	const { text, markup } = await buildListarPage(env, domain, 1);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: markup });
}

// ip-libre has no Consultar: tapping a row in Listar shows this minimal
// detail screen (the IP itself, plus a Borrar button) instead of a full
// field card. Sent as a new message, same as the consultar row-tap card.
async function handleIpDetail(env: Env, chatId: number, domain: DomainConfig, key: string | undefined): Promise<void> {
	if (!key) return;
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, key, {
		reply_markup: keyboard([[button('🗑️ Borrar', encodeCb(['b', domain.letter, key]))], menuButtonRow()]),
	});
}

// Tapping "🗑️ Borrar" transforms the detail card in place (editMessageText,
// since it's a callback on an already-inline message) into a Confirmar/
// Cancelar prompt, and stores a delete-kind flow so 'y'/'x' knows what to do.
async function handleBorrarPrompt(env: Env, callbackQuery: any, domain: DomainConfig, key: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const messageId = callbackQuery.message.message_id;

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'delete',
		domain: domain.id,
		key,
		chatId,
		promptMessageId: messageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);

	await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Borrar "${key}" de IPs libres? Esta acción no se puede deshacer.`, {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

async function handleCallbackQuery(env: Env, callbackQuery: any): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message?.chat?.id;
	const messageId = callbackQuery.message?.message_id;
	const allowedIds = env.ALLOWED_USER_IDS.split(',');

	let alert: Alert;

	try {
		if (!allowedIds.includes(userId)) {
			alert = { text: NOT_ALLOWED, show_alert: true };
			return;
		}

		const [kind, letter, ...rest] = decodeCb(callbackQuery.data ?? '');
		const domain = letter ? domainByLetter(letter) : undefined;

		if (kind === 'n') {
			// no-op page-indicator button — acknowledge only, nothing to do.
		} else if (kind === 'c' && domain) {
			if (domain.actions.includes('consultar')) {
				await handleConsultar(env, chatId, domain, rest[0]);
			} else {
				await handleIpDetail(env, chatId, domain, rest[0]);
			}
		} else if (kind === 'b' && domain && rest[0]) {
			await handleBorrarPrompt(env, callbackQuery, domain, rest[0]);
		} else if (kind === 'l' && domain) {
			const page = Number(rest[0]) || 1;
			const { text, markup } = await buildListarPage(env, domain, page);
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'f' && domain && rest[0] && domain.fields.some((f) => f.id === rest[1] && f.editable)) {
			await handleFieldPick(env, callbackQuery, domain, rest[0], rest[1]);
		} else if (kind === 'd' && domain) {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué quieres hacer con ${domain.label.toLowerCase()}?`, {
				reply_markup: actionMenuKeyboard(domain),
			});
		} else if (kind === 'm') {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, MENU_PROMPT, { reply_markup: domainMenuKeyboard() });
		} else if (kind === 'v' && domain && rest[0]) {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué campo de ${rest[0]} quieres editar?`, {
				reply_markup: fieldPickKeyboard(domain, rest[0]),
			});
		} else if (kind === 'a') {
			const route = resolveAlias(letter ?? '');
			if (!route) {
				alert = { text: 'Acción no reconocida.', show_alert: true };
			} else if (route.action === 'listar') {
				const { text, markup } = await buildListarPage(env, route.domain, 1);
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
			} else if (route.action === 'consultar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, consultarPromptText(route.domain), { reply_markup: { force_reply: true } });
			} else if (route.action === 'crear') {
				await handleCrearPrompt(env, userId, chatId, route.domain);
			} else {
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `Uso: ${aliasFor(route.action, route.domain.id)} <clave>.`);
			}
		} else if (kind === 'y') {
			alert = await handleConfirmFlow(env, callbackQuery);
		} else if (kind === 'x') {
			await handleCancelFlow(env, callbackQuery);
		} else {
			alert = { text: 'Acción no reconocida.', show_alert: true };
		}
	} catch (err) {
		console.error(err);
		alert = { text: GENERIC_ERROR, show_alert: true };
	} finally {
		await answerCallbackQuery(env.TELEGRAM_BOT_TOKEN, callbackQuery.id, alert);
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) {
			return new Response('Unauthorized', { status: 401 });
		}

		const update = (await request.json()) as any;

		if (update.callback_query) {
			await handleCallbackQuery(env, update.callback_query);
			return new Response('ok');
		}

		const message = update.message;
		if (!message?.text) return new Response('ok');

		const userId = String(message.from.id);
		const chatId = message.chat.id;
		const allowedIds = env.ALLOWED_USER_IDS.split(',');

		if (!allowedIds.includes(userId)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, NOT_ALLOWED);
			return new Response('ok');
		}

		if (message.reply_to_message) {
			const consultarDomain = CONSULTAR_PROMPT_DOMAIN[message.reply_to_message.text ?? ''];
			try {
				if (consultarDomain) {
					if (isCancelWord(message.text)) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Consulta cancelada.');
					} else {
						await handleConsultar(env, chatId, consultarDomain, message.text.trim());
					}
				} else {
					await handleFlowReply(env, userId, chatId, message);
				}
			} catch (err) {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, GENERIC_ERROR);
				console.error(err);
			}
			return new Response('ok');
		}

		const parts = message.text.trim().split(' ');
		const command = parts[0];

		try {
			if (command === '/admin_fix_servidor_header') {
				// TEMPORARY: confirms/creates the real "ULTIMA ACTUALIZACION" header
				// in Servidores. Remove this branch once confirmed (see ensureHeader).
				const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
				const result = await ensureHeader(accessToken, env.SHEET_ID, DOMAINS.servidor, 'ultima-actualizacion');
				await sendMessage(
					env.TELEGRAM_BOT_TOKEN,
					chatId,
					result.wrote
						? `No existía (encontré: "${result.before || '(vacío)'}"), la creé: "ULTIMA ACTUALIZACION" en D1 de Servidores.`
						: `Ya existía: "${result.before}". No toqué nada.`,
				);
			} else if (command === '/admin_fix_ip_libres_header') {
				// TEMPORARY: confirms/creates the real "ULTIMA ACTUALIZACION" header
				// in IPs Libres (column B does not exist there yet). Remove this
				// branch once confirmed (see ensureHeader and /admin_fix_servidor_header above).
				const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
				const result = await ensureHeader(accessToken, env.SHEET_ID, DOMAINS['ip-libre'], 'ultima-actualizacion');
				await sendMessage(
					env.TELEGRAM_BOT_TOKEN,
					chatId,
					result.wrote
						? `No existía (encontré: "${result.before || '(vacío)'}"), la creé: "ULTIMA ACTUALIZACION" en B1 de IPs Libres.`
						: `Ya existía: "${result.before}". No toqué nada.`,
				);
			} else if (command === '/menu') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, MENU_PROMPT, { reply_markup: domainMenuKeyboard() });
			} else if (command === '/consultar' || command === '/editar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, DEPRECATION_NOTICE);
			} else if (!command.startsWith('/')) {
				// No leading slash: treat the whole message as an equipo control
				// number and consult it directly, no /ce needed.
				await handleConsultar(env, chatId, DOMAINS.equipo, message.text.trim());
			} else {
				const route = resolveAlias(command);
				if (!route) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, MENU_PROMPT, { reply_markup: domainMenuKeyboard() });
				} else if (route.action === 'consultar') {
					await handleConsultar(env, chatId, route.domain, parts[1]);
				} else if (route.action === 'editar') {
					await handleEditar(env, chatId, route.domain, parts);
				} else if (route.action === 'listar') {
					await handleListar(env, chatId, route.domain);
				} else {
					await handleCrearPrompt(env, userId, chatId, route.domain);
				}
			}
		} catch (err) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, GENERIC_ERROR);
			console.error(err);
		}

		return new Response('ok');
	},
};
