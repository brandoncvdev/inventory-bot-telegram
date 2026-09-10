import { getGoogleAccessToken } from './google-auth';
import { deleteRow, ensureHeader, fetchRows, findRowByKey, insertRow, updateCells, type CellUpdate, type FoundRow } from './sheets';
import { aliasFor, DOMAINS, domainByLetter, resolveAlias, type ActionId, type DomainConfig, type DomainId } from './domains';
import { findInsertionIndex, isValidIpv4 } from './ip';
import { hasRole, parseUserRoles, type Role } from './roles';
import { logAction } from './audit';
import { findTonerReadingsByIp, isLowToner, logTonerReading } from './toner';
import {
	answerCallbackQuery,
	button,
	decodeCb,
	editMessageText,
	encodeCb,
	keyboard,
	sendMessage,
	type InlineKeyboardButton,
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
// Two distinct denial messages, never conflated: NOT_ALLOWED is for a user id
// that isn't in ALLOWED_USER_IDS at all (or was dropped for an unrecognized
// role -- same fail-closed outcome, see roles.ts); INSUFFICIENT_ROLE is for a
// registered user whose role is too low for the specific action attempted.
const NOT_ALLOWED = 'No tienes permiso para usar este bot.';
const INSUFFICIENT_ROLE = 'No tenés permiso para esa acción.';
const GENERIC_ERROR = 'Ocurrió un error procesando tu solicitud.';
const EDIT_EXPIRED = 'La edición expiró, vuelve a empezar.';
const PAGE_SIZE = 10;
const FLOW_TTL_MS = 5 * 60 * 1000;

type Alert = { text: string; show_alert: true } | undefined;

function insufficientRoleAlert(): Alert {
	return { text: INSUFFICIENT_ROLE, show_alert: true };
}

const ACTION_LABELS: Record<ActionId, string> = {
	consultar: 'Consultar',
	editar: 'Editar',
	listar: 'Listar',
	crear: 'Crear',
};

// Permission matrix (single source of truth, referenced everywhere a gated
// action is dispatched): viewer can consultar/listar; editor additionally
// gets editar/crear. Borrar has no ActionId (it's never a top-level menu
// action) and is gated directly against 'admin' at its two call sites below.
const ACTION_ROLE: Record<ActionId, Role> = {
	consultar: 'viewer',
	listar: 'viewer',
	editar: 'editor',
	crear: 'editor',
};

const MENU_PROMPT = 'Elige un tipo de registro:';

// Lecturas de Tóner is deliberately NOT a DomainConfig (see the big comment
// on the handlers below) -- 't' ("tóner") is its callback-data/alias letter,
// chosen and wired by hand alongside DOMAINS rather than inside it.
const TONER_LETTER = 't';
const TONER_LABEL = 'Lecturas de Tóner';
const TONER_CREAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';
const TONER_LISTAR_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora para ver su historial:';
const TONER_INVALID_VALUE = 'Valor inválido. Escribe';
const LOW_TONER_THRESHOLD = 20;
const TONER_SEED_CAPTURADO_POR = 'Migración inicial';

// TEMPORARY: real historical readings from the user's legacy spreadsheet
// (reviewed and approved for this one-time migration), consumed only by
// /admin_seed_lecturas_toner. Remove alongside that command once the
// migration is confirmed done. Already correctly split negro-only vs
// full-color by construction -- no TIPO re-derivation needed here.
const LECTURAS_TONER_SEED: { ip: string; negro: number; azul?: number; rosa?: number; amarillo?: number; fecha: string }[] = [
	{ ip: '172.16.1.099', negro: 80, fecha: '2026-09-01' },
	{ ip: '172.16.1.077', negro: 20, fecha: '2026-09-01' },
	{ ip: '172.16.1.072', negro: 10, fecha: '2026-09-01' },
	{ ip: '172.16.1.176', negro: 90, fecha: '2026-09-01' },
	{ ip: '172.16.1.186', negro: 20, fecha: '2026-09-01' },
	{ ip: '172.16.1.161', negro: 100, fecha: '2026-09-01' },
	{ ip: '172.16.1.219', negro: 90, fecha: '2026-09-01' },
	{ ip: '172.16.1.095', negro: 50, fecha: '2026-09-01' },
	{ ip: '172.16.1.088', negro: 60, fecha: '2026-09-01' },
	{ ip: '172.16.1.200', negro: 60, fecha: '2026-09-01' },
	{ ip: '172.16.1.210', negro: 70, fecha: '2026-09-01' },
	{ ip: '172.16.1.215', negro: 10, fecha: '2026-09-01' },
	{ ip: '172.16.1.222', negro: 70, fecha: '2026-09-01' },
	{ ip: '172.16.1.060', negro: 80, fecha: '2026-09-01' },
	{ ip: '172.16.1.061', negro: 100, fecha: '2026-09-01' },
	{ ip: '172.16.1.169', negro: 20, fecha: '2026-09-01' },
	{ ip: '172.16.1.201', negro: 70, fecha: '2026-09-01' },
	{ ip: '172.16.1.202', negro: 20, fecha: '2026-09-07' },
	{ ip: '172.16.1.223', negro: 100, fecha: '2026-09-01' },
	{ ip: '172.16.1.028', negro: 92, azul: 32, rosa: 27, amarillo: 93, fecha: '2026-08-10' },
	{ ip: '172.16.1.086', negro: 96, azul: 37, rosa: 87, amarillo: 91, fecha: '2026-08-10' },
	{ ip: '172.16.1.218', negro: 90, azul: 30, rosa: 30, amarillo: 75, fecha: '2026-08-10' },
	{ ip: '172.16.1.203', negro: 47, azul: 79, rosa: 1, amarillo: 83, fecha: '2026-08-10' },
	{ ip: '172.16.1.044', negro: 91, azul: 91, rosa: 99, amarillo: 93, fecha: '2026-08-10' },
	{ ip: '172.16.1.170', negro: 10, azul: 90, rosa: 80, amarillo: 75, fecha: '2026-08-10' },
	{ ip: '172.16.1.220', negro: 15, azul: 80, rosa: 99, amarillo: 55, fecha: '2026-08-10' },
];

function chunk<T>(items: T[], size: number): T[][] {
	const rows: T[][] = [];
	for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
	return rows;
}

function domainMenuKeyboard(): InlineKeyboardMarkup {
	const buttons = [
		...Object.values(DOMAINS).map((d) => button(d.label, encodeCb(['d', d.letter]))),
		button(TONER_LABEL, encodeCb(['d', TONER_LETTER])),
	];
	return keyboard(chunk(buttons, 2));
}

// Lecturas de Tóner's own action selector, hand-rolled the same way
// actionMenuKeyboard is for a real DomainConfig (role-filtered Listar/Crear,
// chunked 2 per row, Menú row appended) since it isn't one.
function tonerActionMenuKeyboard(role: Role): InlineKeyboardMarkup {
	const buttons: InlineKeyboardButton[] = [];
	if (hasRole(role, ACTION_ROLE.listar)) buttons.push(button('Listar', encodeCb(['tl'])));
	if (hasRole(role, ACTION_ROLE.crear)) buttons.push(button('Crear', encodeCb(['tc'])));
	return keyboard([...chunk(buttons, 2), [button('◀ Menú', encodeCb(['m']))]]);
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

// Hide what the caller's role can't use rather than showing then erroring:
// only render a button for an action this role is allowed to perform. Borrar
// is never a top-level menu action for any domain (unchanged), so it never
// appears here regardless of role.
function actionMenuKeyboard(domain: DomainConfig, role: Role): InlineKeyboardMarkup {
	const visibleActions = domain.actions.filter((action) => hasRole(role, ACTION_ROLE[action]));
	const buttons = visibleActions.map((action) => button(ACTION_LABELS[action], encodeCb(['a', aliasFor(action, domain.id)])));
	return keyboard([...chunk(buttons, 2), [button('◀ Menú', encodeCb(['m']))]]);
}

// Consultar can't be answered by a button alone (it needs a key), and typing
// the full alias is exactly what we're trying to avoid — so tapping Consultar
// opens a force_reply prompt, same shape as the guided-edit value step: the
// bot asks, the user just types the number, no /ce required. Telegram's
// editMessageText can't attach a ForceReply (only inline keyboards), so this
// sends a fresh message rather than editing the menu in place.
// Spelled out explicitly per domain (not a generic "escribe la clave") so the
// prompt itself sets correct expectations -- confusion like typing a name or
// a control number where only an exact key used to work came from prompts
// that didn't say what else was accepted.
const CONSULTAR_HINT: Record<DomainId, string> = {
	equipo: 'el número de control o el nombre de usuario',
	servidor: 'la IP o el último octeto',
	impresora: 'la IP, el último octeto, o el # de control',
	'ip-libre': 'la IP',
};

function consultarPromptText(domain: DomainConfig): string {
	return `Escribe ${CONSULTAR_HINT[domain.id]}:`;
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

async function sendConsultarCard(env: Env, chatId: number, domain: DomainConfig, found: FoundRow, role: Role) {
	const key = found.row[0];
	const text = domain.fields.map((field, index) => `${field.label}: ${found.row[index]}`).join('\n');
	// Only offer the Editar shortcut to a role that could actually use it.
	const rows = hasRole(role, ACTION_ROLE.editar)
		? [[button('✏️ Editar', encodeCb(['v', domain.letter, key]))], menuButtonRow()]
		: [menuButtonRow()];
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: keyboard(rows) });
}

async function handleConsultar(env: Env, chatId: number, domain: DomainConfig, key: string | undefined, role: Role) {
	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('consultar', domain.id)} <clave>.`);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, domain, key);

	if (resolution.kind === 'found') {
		await sendConsultarCard(env, chatId, domain, resolution.row, role);
		return;
	}

	if (resolution.kind === 'ambiguous') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Encontré ${resolution.matches.length} coincidencias para "${key}":`, {
			reply_markup: ambiguousMatchesKeyboard(domain, resolution.matches),
		});
		return;
	}

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key), { reply_markup: keyboard([menuButtonRow()]) });
}

async function handleEditar(env: Env, chatId: number, domain: DomainConfig, parts: string[], role: Role) {
	if (!hasRole(role, ACTION_ROLE.editar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const key = parts[1];

	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('editar', domain.id)} <clave>.`);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, domain, key);

	if (resolution.kind === 'not-found') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key), { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}

	if (resolution.kind === 'ambiguous') {
		// Land on the same pick list consultar uses rather than a dedicated
		// edit-picker: the user taps the right record's consultar card, then
		// its own Editar button. Ambiguity is rare (2+ exact/name matches),
		// so this one extra tap beats building a second callback path.
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Encontré ${resolution.matches.length} coincidencias para "${key}", elige una:`, {
			reply_markup: ambiguousMatchesKeyboard(domain, resolution.matches),
		});
		return;
	}

	const realKey = resolution.row.row[0];
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué campo de ${realKey} quieres editar?`, {
		reply_markup: fieldPickKeyboard(domain, realKey),
	});
}

function todayInMexicoCity(): string {
	return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
}

async function extractSentMessageId(response: Response): Promise<number> {
	const body = (await response.json()) as { result?: { message_id?: number } };
	return body.result?.message_id ?? 0;
}

// Telegram's callback_query.from already carries first_name and optionally
// username -- no extra API call needed to get a human-readable USUARIO for
// the audit log. Falls back to @username, then to just the id, if first_name
// is absent.
function userLabelFor(from: { id: number; first_name?: string; username?: string }): string {
	const name = from.first_name ?? (from.username ? `@${from.username}` : undefined);
	return name ? `${name} (id:${from.id})` : `(id:${from.id})`;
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
	if (kind === 'create' || kind === 'toner') return 'Creación cancelada.';
	if (kind === 'delete') return 'Eliminación cancelada.';
	return 'Edición cancelada.';
}

// Tapping "Crear" (button or /nf) sends a force_reply prompt, same shape as
// the guided-edit value prompt: the bot asks for the new IP, the reply is
// validated (duplicate + IPv4 shape) and then confirmed before any write.
async function handleCrearPrompt(env: Env, userId: string, chatId: number, domain: DomainConfig, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.crear)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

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

// Lecturas de Tóner's Crear is a 3-step guided flow (kind 'toner'):
//   1. force_reply for the printer's IP (tonerStage 'ip')
//   2. found in Impresora -> force_reply for its value(s) (tonerStage 'values') --
//      one NEGRO-only prompt for B/N (or unset, treated the same as B/N since
//      the TIPO seed may not have reached every printer yet), or one
//      space-separated NEGRO AZUL ROSA AMARILLO prompt for COLOR. A single
//      combined prompt (rather than 4 sequential ones) keeps this flow the
//      same shape (one FlowState, one 'value' string) as edit/create.
//   3. Confirmar/Cancelar, same as every other guided flow.
async function handleTonerCrearPrompt(env: Env, userId: string, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.crear)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, TONER_CREAR_IP_PROMPT, { reply_markup: { force_reply: true } });
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'toner',
		// The flow concerns a specific Impresora row (key = its IP) -- 'impresora'
		// is the correct domain here, same semantics as an edit/delete flow's key.
		domain: 'impresora',
		key: '',
		tonerStage: 'ip',
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

type IdentifierResolution = { kind: 'found'; row: FoundRow } | { kind: 'not-found' } | { kind: 'ambiguous'; matches: FoundRow[] };

/**
 * Resolves a user-typed identifier to exactly one row in `domain`. People
 * reach for whichever identifier they already have in front of them -- the
 * key, an IP (full or last octet), a "# Control" number, or a name -- so this
 * tries progressively fuzzier criteria until exactly one match survives:
 *   1. Exact match (trimmed both sides, same tolerance as findRowByKey, since
 *      a stray space on a real cell must not silently break an otherwise-
 *      exact match) against the key field, or the domain's 'ip'/'no-control'
 *      fields when it has them (equipo's key already *is* 'no-control';
 *      impresora's key already *is* 'ip' -- checking both is a harmless
 *      redundancy there and the only way either field gets checked on the
 *      other domain).
 *   2. If the domain declares a `searchField` (e.g. equipo's 'usuario'), a
 *      case-insensitive substring match against it.
 *   3. If the domain has an 'ip' field, the *last* dot-separated segment of
 *      every known IP, so typing e.g. "099" finds "172.16.1.099" without
 *      the full address.
 * Each tier is checked in full before falling through to the next, so a
 * later, fuzzier tier can never shadow an earlier, more specific match. Zero
 * matches at every tier -> not-found; 2+ matches within one tier -> ambiguous,
 * so the caller offers them as a pick list rather than guessing which one was
 * meant.
 */
async function resolveIdentifier(accessToken: string, sheetId: string, domain: DomainConfig, input: string): Promise<IdentifierResolution> {
	const trimmed = input.trim();
	const { rows } = await fetchRows(accessToken, sheetId, domain);
	const withRowNumbers = rows.map((row, index) => ({ rowNumber: index + 2, row }));

	const ipIndex = domain.fields.findIndex((f) => f.id === 'ip');
	const noControlIndex = domain.fields.findIndex((f) => f.id === 'no-control');
	const identifierIndexes = [...new Set([0, ipIndex, noControlIndex].filter((i) => i !== -1))];

	const exact = withRowNumbers.filter(({ row }) => identifierIndexes.some((i) => (row[i] ?? '').trim() === trimmed));
	if (exact.length === 1) return { kind: 'found', row: exact[0] };
	if (exact.length > 1) return { kind: 'ambiguous', matches: exact };

	if (domain.searchField) {
		const searchIndex = domain.fields.findIndex((f) => f.id === domain.searchField);
		const needle = trimmed.toLowerCase();
		const bySearch = withRowNumbers.filter(({ row }) => (row[searchIndex] ?? '').toLowerCase().includes(needle));
		if (bySearch.length === 1) return { kind: 'found', row: bySearch[0] };
		if (bySearch.length > 1) return { kind: 'ambiguous', matches: bySearch };
	}

	if (ipIndex !== -1) {
		const byOctet = withRowNumbers.filter(({ row }) => (row[ipIndex] ?? '').trim().split('.').pop() === trimmed);
		if (byOctet.length === 1) return { kind: 'found', row: byOctet[0] };
		if (byOctet.length > 0) return { kind: 'ambiguous', matches: byOctet };
	}

	return { kind: 'not-found' };
}

function ambiguousMatchesKeyboard(domain: DomainConfig, matches: FoundRow[]): InlineKeyboardMarkup {
	const rows = matches.map(({ row }) => [button(domain.listLabel(row), encodeCb(['c', domain.letter, row[0]]))]);
	return keyboard([...rows, menuButtonRow()]);
}

function ambiguousIpText(input: string, matches: FoundRow[]): string {
	const ips = matches.map((m) => m.row[0]);
	return `Hay ${ips.length} impresoras que coinciden con "${input}":\n${ips.join('\n')}\nEscribe la IP completa.`;
}

async function handleTonerIpReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string, role: Role): Promise<void> {
	// Defense in depth, same reasoning as the create-kind re-check above.
	if (!hasRole(role, ACTION_ROLE.crear)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const input = text.trim();
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, DOMAINS.impresora, input);

	if (resolution.kind === 'not-found') {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`);
		return;
	}
	if (resolution.kind === 'ambiguous') {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, ambiguousIpText(input, resolution.matches));
		return;
	}

	const found = resolution.row;
	const ip = found.row[0];
	const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
	// Unset/anything but "COLOR" is treated as B/N -- the TIPO seed may not
	// have reached every printer yet, and defaulting to the smaller prompt
	// (NEGRO only) is the safe fallback.
	const tonerTipo: 'B/N' | 'COLOR' = (found.row[tipoIndex] ?? '').trim().toUpperCase() === 'COLOR' ? 'COLOR' : 'B/N';

	const promptText =
		tonerTipo === 'COLOR' ? 'Escribe NEGRO AZUL ROSA AMARILLO (0-100, separados por espacio):' : 'Escribe el valor de NEGRO (0-100):';
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, promptText, { reply_markup: { force_reply: true } });
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const nextFlow: FlowState = {
		v: 1,
		kind: 'toner',
		domain: 'impresora',
		key: ip,
		tonerStage: 'values',
		tonerTipo,
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, nextFlow);
}

/** Parses+validates the values reply: 1 integer (B/N) or 4 space-separated
 * integers (COLOR), each 0-100. Returns null (reject, no write, no flow
 * change) on any shape or range violation. */
function parseTonerValues(text: string, tonerTipo: 'B/N' | 'COLOR'): number[] | null {
	const parts = text.trim().split(/\s+/);
	const expectedCount = tonerTipo === 'COLOR' ? 4 : 1;
	if (parts.length !== expectedCount) return null;

	const numbers = parts.map(Number);
	if (numbers.some((n) => !Number.isInteger(n) || n < 0 || n > 100)) return null;

	return numbers;
}

async function handleTonerValuesReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const tonerTipo = flow.tonerTipo!;
	const numbers = parseTonerValues(text, tonerTipo);

	if (!numbers) {
		const expectedLabel = tonerTipo === 'COLOR' ? 'NEGRO AZUL ROSA AMARILLO' : 'NEGRO';
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `${TONER_INVALID_VALUE} ${expectedLabel} como entero(s) entre 0 y 100.`);
		return;
	}

	await putFlow(env.FLOW_KV, userId, { ...flow, value: text.trim() });

	const [negro, azul, rosa, amarillo] = numbers;
	const lines = [`NEGRO: ${negro}%`];
	if (tonerTipo === 'COLOR') lines.push(`AZUL: ${azul}%`, `ROSA: ${rosa}%`, `AMARILLO: ${amarillo}%`);

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Registrar esta lectura para ${flow.key}?\n${lines.join('\n')}`, {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

async function handleFlowReply(env: Env, userId: string, chatId: number, message: any, role: Role): Promise<void> {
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
		// Defense in depth (same reasoning as the confirm-step re-check below):
		// a create-kind flow can only normally exist because handleCrearPrompt
		// already checked editor+ at entry, but re-derive and re-check here too
		// rather than trusting that entry check still holds.
		if (!hasRole(role, ACTION_ROLE.crear)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
			return;
		}
		await handleCrearReply(env, userId, chatId, flow, message.text as string);
		return;
	}

	if (flow.kind === 'toner') {
		if (flow.tonerStage === 'ip') {
			await handleTonerIpReply(env, userId, chatId, flow, message.text as string, role);
		} else {
			// Defense in depth, same reasoning as the create-kind re-check above.
			if (!hasRole(role, ACTION_ROLE.crear)) {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				return;
			}
			await handleTonerValuesReply(env, userId, chatId, flow, message.text as string);
		}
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

async function handleConfirmCreate(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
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
	await logAction(accessToken, env.SHEET_ID, { userId, userLabel, action: 'crear', domain: domain.id, key: newIp, detail: newIp });
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Agregué "${newIp}" a IPs libres.`);
	return undefined;
}

async function handleConfirmToner(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	const ip = flow.key;
	const tonerTipo = flow.tonerTipo!;
	const [negro, azul, rosa, amarillo] = flow.value!.trim().split(/\s+/).map(Number);
	const isColor = tonerTipo === 'COLOR';

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	// This append IS the primary write (see toner.ts's logTonerReading doc
	// comment) -- unlike logAction, it's never wrapped/swallowed: a failure
	// here throws and is reported to the user via the caller's GENERIC_ERROR
	// alert, same as any other failed write in this file.
	await logTonerReading(accessToken, env.SHEET_ID, {
		ip,
		negro,
		azul: isColor ? azul : undefined,
		rosa: isColor ? rosa : undefined,
		amarillo: isColor ? amarillo : undefined,
		capturadoPor: userLabel,
	});
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'crear',
		domain: 'lectura-toner',
		key: ip,
		detail: flow.value!,
	});
	await clearFlow(env.FLOW_KV, userId);

	const warnings: string[] = [];
	const maybeWarn = (label: string, value: number | undefined) => {
		if (value !== undefined && isLowToner(value, LOW_TONER_THRESHOLD)) {
			warnings.push(`⚠️ ${label} está en ${value}%, por debajo del umbral.`);
		}
	};
	maybeWarn('Negro', negro);
	if (isColor) {
		maybeWarn('Azul', azul);
		maybeWarn('Rosa', rosa);
		maybeWarn('Amarillo', amarillo);
	}

	const base = `Registré la lectura de tóner de ${ip}.`;
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, warnings.length > 0 ? `${base}\n${warnings.join('\n')}` : base);
	return undefined;
}

async function handleConfirmDelete(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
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
	await logAction(accessToken, env.SHEET_ID, { userId, userLabel, action: 'borrar', domain: domain.id, key: flow.key, detail: flow.key });
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Borré "${flow.key}" de IPs libres.`);
	return undefined;
}

async function handleConfirmFlow(env: Env, callbackQuery: any, role: Role): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const userLabel = userLabelFor(callbackQuery.from);

	const flow = await getFlow(env.FLOW_KV, userId);
	// A delete flow has no value-capture step -- Confirmar is offered right
	// after the Borrar tap -- so only edit/create require flow.value to be set.
	if (!flow || (flow.kind !== 'delete' && flow.value === undefined)) {
		return { text: EDIT_EXPIRED, show_alert: true };
	}

	// Defense in depth: 'y'/'x' serve edit/create/delete/toner alike via this
	// one shared confirm handler, reached from several entry points that
	// already checked role on the way in (kind f/v for edit, the Crear prompt
	// for create/toner, kind b for delete). Never trust that the entry point
	// checked correctly -- re-derive the required role from flow.kind here
	// too, right before the real Sheets write happens.
	let requiredRole: Role;
	if (flow.kind === 'delete') requiredRole = 'admin';
	else if (flow.kind === 'create' || flow.kind === 'toner') requiredRole = ACTION_ROLE.crear;
	else requiredRole = ACTION_ROLE.editar;
	if (!hasRole(role, requiredRole)) {
		return insufficientRoleAlert();
	}

	if (flow.kind === 'create') {
		return handleConfirmCreate(env, userId, chatId, flow, userLabel);
	}
	if (flow.kind === 'delete') {
		return handleConfirmDelete(env, userId, chatId, flow, userLabel);
	}
	if (flow.kind === 'toner') {
		return handleConfirmToner(env, userId, chatId, flow, userLabel);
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
	const currentValue = found.row[domain.fields.indexOf(field)] ?? '';
	const updates: CellUpdate[] = [{ fieldId: flow.fieldId!, value: flow.value! }];
	if (domain.autoStamp && domain.autoStamp.fieldId !== flow.fieldId) {
		updates.push({ fieldId: domain.autoStamp.fieldId, value: todayInMexicoCity() });
	}

	await updateCells(accessToken, env.SHEET_ID, domain, found.rowNumber, updates);
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'editar',
		domain: domain.id,
		key: flow.key,
		detail: `${field.label}: ${currentValue || '(vacío)'} → ${flow.value}`,
	});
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

function tonerLineLabel(row: string[]): string {
	const [fecha, , negro, azul, rosa, amarillo] = row;
	const parts = [`NEGRO ${negro}%`];
	if (azul) parts.push(`AZUL ${azul}%`);
	if (rosa) parts.push(`ROSA ${rosa}%`);
	if (amarillo) parts.push(`AMARILLO ${amarillo}%`);
	return `${fecha} — ${parts.join(', ')}`;
}

// Lecturas de Tóner's Listar is per-printer (filtered by IP), not a listing
// of every row in the tab -- so it can't reuse buildListarPage's generic
// fetchRows(domain) as-is. Same 10/page + ⏮◀▶⏭ + menuButtonRow() shape,
// but each entry renders as a plain text line (there's no per-reading detail
// screen to tap into -- it's a history log, not an editable row) and the
// page/nav callback carries the IP alongside the page number (kind 'tp').
async function buildTonerListarPage(env: Env, ip: string, page: number): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const chronological = await findTonerReadingsByIp(accessToken, env.SHEET_ID, ip);
	const mostRecentFirst = [...chronological].reverse();

	const totalPages = Math.max(1, Math.ceil(mostRecentFirst.length / PAGE_SIZE));
	const currentPage = Math.min(Math.max(page, 1), totalPages);
	const start = (currentPage - 1) * PAGE_SIZE;
	const pageRows = mostRecentFirst.slice(start, start + PAGE_SIZE);

	const header =
		pageRows.length > 0 ? `Lecturas de tóner de ${ip} — página ${currentPage} de ${totalPages}` : `No hay lecturas de tóner para "${ip}".`;
	const text = [header, ...pageRows.map(tonerLineLabel)].join('\n');

	const navRow = [];
	if (currentPage > 2) navRow.push(button('⏮', encodeCb(['tp', ip, '1'])));
	if (currentPage > 1) navRow.push(button('◀', encodeCb(['tp', ip, String(currentPage - 1)])));
	if (currentPage < totalPages) navRow.push(button('▶', encodeCb(['tp', ip, String(currentPage + 1)])));
	if (currentPage < totalPages - 1) navRow.push(button('⏭', encodeCb(['tp', ip, String(totalPages)])));

	return { text, markup: keyboard([...(navRow.length > 0 ? [navRow] : []), menuButtonRow()]) };
}

async function handleTonerListarPrompt(env: Env, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.listar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, TONER_LISTAR_PROMPT, { reply_markup: { force_reply: true } });
}

// No FlowState here, on purpose: like consultar's reply-to-prompt handling,
// this is a read-only query answered by matching the literal prompt text on
// message.reply_to_message -- it never needs KV state or a Confirmar step.
async function handleTonerListarReply(env: Env, chatId: number, input: string, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.listar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, DOMAINS.impresora, input);

	if (resolution.kind === 'not-found') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`);
		return;
	}
	if (resolution.kind === 'ambiguous') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, ambiguousIpText(input, resolution.matches));
		return;
	}

	const { text, markup } = await buildTonerListarPage(env, resolution.row.row[0], 1);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: markup });
}

async function handleListar(env: Env, chatId: number, domain: DomainConfig) {
	const { text, markup } = await buildListarPage(env, domain, 1);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: markup });
}

// ip-libre has no Consultar: tapping a row in Listar shows this minimal
// detail screen (the IP itself, plus a Borrar button) instead of a full
// field card. Sent as a new message, same as the consultar row-tap card.
async function handleIpDetail(env: Env, chatId: number, domain: DomainConfig, key: string | undefined, role: Role): Promise<void> {
	if (!key) return;
	// A non-admin sees just the IP text with the Menú row: no Borrar option,
	// no error -- it simply isn't offered.
	const rows = hasRole(role, 'admin') ? [[button('🗑️ Borrar', encodeCb(['b', domain.letter, key]))], menuButtonRow()] : [menuButtonRow()];
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, key, { reply_markup: keyboard(rows) });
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
	const roles = parseUserRoles(env.ALLOWED_USER_IDS);
	const role = roles.get(userId);

	let alert: Alert;

	try {
		if (!role) {
			alert = { text: NOT_ALLOWED, show_alert: true };
			return;
		}

		const [kind, letter, ...rest] = decodeCb(callbackQuery.data ?? '');
		const domain = letter ? domainByLetter(letter) : undefined;

		if (kind === 'n') {
			// no-op page-indicator button — acknowledge only, nothing to do.
		} else if (kind === 'c' && domain) {
			if (domain.actions.includes('consultar')) {
				await handleConsultar(env, chatId, domain, rest[0], role);
			} else {
				await handleIpDetail(env, chatId, domain, rest[0], role);
			}
		} else if (kind === 'b' && domain && rest[0]) {
			if (!hasRole(role, 'admin')) {
				alert = insufficientRoleAlert();
			} else {
				await handleBorrarPrompt(env, callbackQuery, domain, rest[0]);
			}
		} else if (kind === 'l' && domain) {
			const page = Number(rest[0]) || 1;
			const { text, markup } = await buildListarPage(env, domain, page);
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'f' && domain && rest[0] && domain.fields.some((f) => f.id === rest[1] && f.editable)) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleFieldPick(env, callbackQuery, domain, rest[0], rest[1]);
			}
		} else if (kind === 'd' && domain) {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué quieres hacer con ${domain.label.toLowerCase()}?`, {
				reply_markup: actionMenuKeyboard(domain, role),
			});
		} else if (kind === 'd' && letter === TONER_LETTER) {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué quieres hacer con ${TONER_LABEL.toLowerCase()}?`, {
				reply_markup: tonerActionMenuKeyboard(role),
			});
		} else if (kind === 'tc') {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleTonerCrearPrompt(env, userId, chatId, role);
			}
		} else if (kind === 'tl') {
			if (!hasRole(role, ACTION_ROLE.listar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleTonerListarPrompt(env, chatId, role);
			}
		} else if (kind === 'tp' && rest[0]) {
			// rest here is [ip, page] -- 'tp' has no domain letter, so `letter`
			// itself holds the ip and rest[0] the page (decodeCb's 2nd part).
			const page = Number(rest[0]) || 1;
			const { text, markup } = await buildTonerListarPage(env, letter!, page);
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'm') {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, MENU_PROMPT, { reply_markup: domainMenuKeyboard() });
		} else if (kind === 'v' && domain && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué campo de ${rest[0]} quieres editar?`, {
					reply_markup: fieldPickKeyboard(domain, rest[0]),
				});
			}
		} else if (kind === 'a') {
			const route = resolveAlias(letter ?? '');
			if (!route) {
				alert = { text: 'Acción no reconocida.', show_alert: true };
			} else if (!hasRole(role, ACTION_ROLE[route.action])) {
				alert = insufficientRoleAlert();
			} else if (route.action === 'listar') {
				const { text, markup } = await buildListarPage(env, route.domain, 1);
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
			} else if (route.action === 'consultar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, consultarPromptText(route.domain), { reply_markup: { force_reply: true } });
			} else if (route.action === 'crear') {
				await handleCrearPrompt(env, userId, chatId, route.domain, role);
			} else {
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `Uso: ${aliasFor(route.action, route.domain.id)} <clave>.`);
			}
		} else if (kind === 'y') {
			alert = await handleConfirmFlow(env, callbackQuery, role);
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
		const roles = parseUserRoles(env.ALLOWED_USER_IDS);
		const role = roles.get(userId);

		if (!role) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, NOT_ALLOWED);
			return new Response('ok');
		}

		if (message.reply_to_message) {
			const consultarDomain = CONSULTAR_PROMPT_DOMAIN[message.reply_to_message.text ?? ''];
			const isTonerListarPrompt = message.reply_to_message.text === TONER_LISTAR_PROMPT;
			try {
				if (consultarDomain) {
					if (isCancelWord(message.text)) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Consulta cancelada.');
					} else {
						await handleConsultar(env, chatId, consultarDomain, message.text.trim(), role);
					}
				} else if (isTonerListarPrompt) {
					if (isCancelWord(message.text)) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Consulta cancelada.');
					} else {
						await handleTonerListarReply(env, chatId, message.text.trim(), role);
					}
				} else {
					await handleFlowReply(env, userId, chatId, message, role);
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
				// Gated behind admin now that roles exist -- previously anyone in
				// ALLOWED_USER_IDS at all could run it.
				if (!hasRole(role, 'admin')) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				} else {
					const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
					const result = await ensureHeader(accessToken, env.SHEET_ID, DOMAINS.servidor, 'ultima-actualizacion');
					await sendMessage(
						env.TELEGRAM_BOT_TOKEN,
						chatId,
						result.wrote
							? `No existía (encontré: "${result.before || '(vacío)'}"), la creé: "ULTIMA ACTUALIZACION" en D1 de Servidores.`
							: `Ya existía: "${result.before}". No toqué nada.`,
					);
				}
			} else if (command === '/admin_fix_ip_libres_header') {
				// TEMPORARY: confirms/creates the real "ULTIMA ACTUALIZACION" header
				// in IPs Libres (column B does not exist there yet). Remove this
				// branch once confirmed (see ensureHeader and /admin_fix_servidor_header above).
				// Gated behind admin now that roles exist, same as above.
				if (!hasRole(role, 'admin')) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				} else {
					const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
					const result = await ensureHeader(accessToken, env.SHEET_ID, DOMAINS['ip-libre'], 'ultima-actualizacion');
					await sendMessage(
						env.TELEGRAM_BOT_TOKEN,
						chatId,
						result.wrote
							? `No existía (encontré: "${result.before || '(vacío)'}"), la creé: "ULTIMA ACTUALIZACION" en B1 de IPs Libres.`
							: `Ya existía: "${result.before}". No toqué nada.`,
					);
				}
			} else if (command === '/admin_fix_impresora_tipo_header') {
				// TEMPORARY: confirms the "TIPO" header cell in Impresoras matches
				// (it already exists with real B/N|COLOR data per the user -- this is
				// read-only in that case, same as the other /admin_fix_* commands).
				// Remove this branch once confirmed (see ensureHeader above).
				if (!hasRole(role, 'admin')) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				} else {
					const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
					const result = await ensureHeader(accessToken, env.SHEET_ID, DOMAINS.impresora, 'tipo');
					await sendMessage(
						env.TELEGRAM_BOT_TOKEN,
						chatId,
						result.wrote
							? `No existía (encontré: "${result.before || '(vacío)'}"), la creé: "TIPO" en H1 de Impresoras.`
							: `Ya existía: "${result.before}". No toqué nada.`,
					);
				}
			} else if (command === '/admin_seed_lecturas_toner') {
				// TEMPORARY: one-time data migration. Writes each historical reading
				// below (extracted from the user's legacy spreadsheet, already
				// correctly split negro-only vs full-color) via logTonerReading,
				// tagged as "Migración inicial" rather than a real user. Does not
				// re-derive or validate TIPO -- the rows are written as given.
				// Remove this branch once the migration is confirmed done.
				if (!hasRole(role, 'admin')) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				} else {
					const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
					let writtenCount = 0;
					let failedCount = 0;

					for (const reading of LECTURAS_TONER_SEED) {
						try {
							await logTonerReading(accessToken, env.SHEET_ID, { ...reading, capturadoPor: TONER_SEED_CAPTURADO_POR });
							writtenCount++;
						} catch (err) {
							console.error('Failed to seed toner reading:', reading.ip, err);
							failedCount++;
						}
					}

					await sendMessage(
						env.TELEGRAM_BOT_TOKEN,
						chatId,
						`Escribí ${writtenCount} lectura(s) de tóner.${failedCount > 0 ? ` Fallaron ${failedCount}.` : ''}`,
					);
				}
			} else if (command === '/nt') {
				await handleTonerCrearPrompt(env, userId, chatId, role);
			} else if (command === '/lt') {
				await handleTonerListarPrompt(env, chatId, role);
			} else if (command === '/menu') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, MENU_PROMPT, { reply_markup: domainMenuKeyboard() });
			} else if (command === '/consultar' || command === '/editar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, DEPRECATION_NOTICE);
			} else if (!command.startsWith('/')) {
				// No leading slash: treat the whole message as an equipo control
				// number and consult it directly, no /ce needed.
				await handleConsultar(env, chatId, DOMAINS.equipo, message.text.trim(), role);
			} else {
				const route = resolveAlias(command);
				if (!route) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, MENU_PROMPT, { reply_markup: domainMenuKeyboard() });
				} else if (route.action === 'consultar') {
					await handleConsultar(env, chatId, route.domain, parts[1], role);
				} else if (route.action === 'editar') {
					await handleEditar(env, chatId, route.domain, parts, role);
				} else if (route.action === 'listar') {
					await handleListar(env, chatId, route.domain);
				} else {
					await handleCrearPrompt(env, userId, chatId, route.domain, role);
				}
			}
		} catch (err) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, GENERIC_ERROR);
			console.error(err);
		}

		return new Response('ok');
	},
};
