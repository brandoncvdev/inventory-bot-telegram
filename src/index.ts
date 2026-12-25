import { getGoogleAccessToken } from './google-auth';
import { deleteRow, ensureHeader, fetchRows, findRowByKey, insertRow, updateCells, type CellUpdate, type FoundRow } from './sheets';
import {
	aliasFor,
	DOMAINS,
	domainByLetter,
	keyIndexOf,
	keyOf,
	resolveAlias,
	type ActionId,
	type DomainConfig,
	type DomainId,
	type FieldDef,
} from './domains';
import { findInsertionIndex, isValidIpv4 } from './ip';
import { EQUIPO_AREAS, findEquipoArea, nextNoControl, pickDireccion, type EquipoArea } from './equipoControl';
import { hasRole, parseUserRoles, type Role } from './roles';
import { logAction } from './audit';
import { findAllTonerReadings, findTonerReadingsByIp, isLowToner, logTonerReading } from './toner';
import { addStock, adjustStock, consumeStock, countAvailable, findAllStockUnits, seedStockPorImpresora, stockForColor } from './stock';
import { buildTonerReportCsv, latestReadingByIp, stockByIp } from './tonerReport';
import {
	createCorrectivoReport,
	createLimpiezaReport,
	createTintaReport,
	findAllReports,
	findOpenReportsByIp,
	getReporteRow,
	isReporteClosed,
	recordCierre,
	recordEntrega,
	recordInicio,
	recordLevantamiento,
	recordNumeroReporte,
	updateReporteCampo,
	type FoundReporteRow,
	type ReporteCampoEditable,
} from './reportes';
import {
	answerCallbackQuery,
	button,
	decodeCb,
	editMessageText,
	encodeCb,
	keyboard,
	sendDocument,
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
const INSUFFICIENT_ROLE = 'No tienes permiso para esa acción.';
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

// HTML-formatted (bold title), so every send/edit of it must pass
// MENU_PROMPT_OPTIONS' parse_mode. Telegram offers no message background
// color -- that's set by each client's theme -- so bold + icon is the most
// distinctive styling available for a text message.
const MENU_PROMPT = '🏠 <b>Menú Principal</b>';
const MENU_PROMPT_PARSE_MODE = 'HTML' as const;

// Lecturas de Tóner is deliberately NOT a DomainConfig (see the big comment
// on the handlers below) -- 't' ("tóner") is its callback-data/alias letter,
// chosen and wired by hand alongside DOMAINS rather than inside it.
const TONER_LETTER = 't';
const TONER_LABEL = 'Lecturas de Tóner';
const TONER_CREAR_IP_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora:';
const TONER_LISTAR_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora para ver su historial:';
const LOW_TONER_THRESHOLD = 20;
const TONER_SEED_CAPTURADO_POR = 'Migración inicial';

// Reportes and Stock de Consumibles are, like Lecturas de Tóner, hand-rolled
// rather than a DomainConfig (their own menu entries, own action selectors,
// own aliases -- see the toner section above for the established shape).
// Letters chosen to avoid colliding with DOMAINS' e/s/i/f and toner's t:
// 'r' for Reportes (free), 'k' for Stock ("stocK" -- 's' was already taken by
// Servidor).
const REPORTES_LETTER = 'r';
const REPORTES_LABEL = 'Reportes';
const STOCK_LETTER = 'k';
const STOCK_LABEL = 'Stock de Consumibles';

const REPORTES_ACTUALIZAR_PROMPT = 'Escribe la IP, el último octeto, o el # de control de la impresora para actualizar su reporte:';
// "Actualizar" isn't one of the 4 ACTIONS (consultar/editar/listar/crear), so
// it has no entry in domains.ts's ACTION_LETTERS -- 'u' is introduced here
// purely for this hand-rolled slash command, same spirit as toner's /nt /lt.
const REPORTE_LEVANTAMIENTO_PROMPT = 'Escribe el # de reporte del proveedor:';
// Levantamiento's FECHA is never asked -- it always defaults to today
// (todayInMexicoCity()), the same "keep it simple" convention already used
// everywhere else an autoStamp date is written (ip-libre, servidor): one
// thing to type, not two, and nobody has ever needed to backdate a
// levantamiento in practice. Entrega's date IS asked below, since it's
// hand-written on the physical box and may legitimately be typed the day
// after the box was actually received.
const REPORTE_ENTREGA_PROMPT = 'Escribe la fecha de entrega (YYYY-MM-DD):';
const REPORTE_ENTREGA_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// limpieza/correctivo's "Actualizar reporte" prompts -- inicio/cierre mirror
// tinta's levantamiento/entrega shape above, reusing REPORTE_ENTREGA_DATE_PATTERN's
// validation convention for both. Only sent when the user taps "Escribir otra
// fecha" on the date-decision screen (reporteFechaKeyboard) -- "Usar hoy"
// skips typing entirely by feeding todayInMexicoCity() through the same reply
// handler, per live-testing feedback that the common case never needs typing.
const REPORTE_INICIO_PROMPT = 'Escribe la fecha de inicio (visita del técnico) en YYYY-MM-DD:';
const REPORTE_CIERRE_FECHA_PROMPT = 'Escribe la fecha de cierre en formato YYYY-MM-DD:';
// Observaciones is its own step now (previously typed on the same line as the
// fecha de cierre) -- always asked, "-" is how you opt out of it.
const REPORTE_CIERRE_OBSERVACIONES_PROMPT = 'Escribe observaciones sobre lo resuelto:';
const REPORTE_CIERRE_SIN_OBS_TEXT = '¿No hay nada que agregar? Usa el botón:';

// Reportes' Crear flow reuses TONER_CREAR_IP_PROMPT's exact text (defined above) --
// it's the same "resolve this printer" question, no need for a second near-identical
// string. The correctivo motivo's free-text detail prompt is its own, since
// nothing else in the file asks this.
const REPORTE_CORRECTIVO_DETALLE_PROMPT = 'Escribe brevemente qué se va a revisar/reparar:';
// # de reporte is typed by hand (there's no external system generating it) --
// asked last for every motivo (tinta right after its color tap), and optional:
// an "Omitir" button message (kind 'rco') is sent first so the force_reply box
// stays open on the prompt that follows it (same shape as "Sin observaciones").
const REPORTE_NUMERO_PROMPT = 'Escribe el # de reporte (opcional):';
const REPORTE_NUMERO_OMITIR_TEXT = '¿Aún no tienes el # de reporte? Puedes omitirlo y agregarlo después:';
const REPORTE_SIN_NUMERO = '(sin número)';
// "Actualizar reporte" → "Agregar # de reporte" (kind 'ra'): the number is
// required there -- adding it is the whole point of that step.
const REPORTE_AGREGAR_NUMERO_PROMPT = 'Escribe el # de reporte:';

// Agregar stock asks only for the printer identifier -- MODELO is resolved
// from its Impresora row (same as everywhere else it's needed), never typed.
// Cartridge color is then picked via buttons, filtered to the printer's TIPO,
// so there's no free-text MODELO/COLOR/CANTIDAD to get wrong.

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

// Per-category emoji, keyed by the same letter used in the menu's callback
// data. Only the main-menu button text gets it -- domain.label / *_LABEL stay
// plain because they're also interpolated into sentences ("No encontré
// equipo ...", "Equipo — página 1 de 3"), where an emoji would read oddly.
const MENU_EMOJI: Record<string, string> = {
	e: '🖥️',
	s: '🗄️',
	i: '🖨️',
	f: '🌐',
	[TONER_LETTER]: '💧',
	[REPORTES_LETTER]: '📋',
	[STOCK_LETTER]: '📦',
};

// 'primary' (blue) only on these top-level category buttons, so the entry
// point reads as distinct from the plain action/nav buttons deeper in.
function menuCategoryButton(letter: string, label: string): InlineKeyboardButton {
	return button(`${MENU_EMOJI[letter]} ${label}`, encodeCb(['d', letter]), 'primary');
}

function domainMenuKeyboard(): InlineKeyboardMarkup {
	const buttons = [
		...Object.values(DOMAINS).map((d) => menuCategoryButton(d.letter, d.label)),
		menuCategoryButton(TONER_LETTER, TONER_LABEL),
		menuCategoryButton(REPORTES_LETTER, REPORTES_LABEL),
		menuCategoryButton(STOCK_LETTER, STOCK_LABEL),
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
	if (hasRole(role, ACTION_ROLE.listar)) buttons.push(button('📊 Informe', encodeCb(['ti'])));
	return keyboard([...chunk(buttons, 2), [button('◀ Menú', encodeCb(['m']))]]);
}

// Reportes' own action selector -- same hand-rolled shape as toner's, above.
// "Listar reportes" needs no input (global listing, unlike toner's per-IP
// history) so it's kind 'rl', not a force_reply prompt. "Actualizar reporte"
// is editor+ (it's edit/write-shaped, not create-shaped), gated the same way
// consultar/editar/listar/crear are via ACTION_ROLE.
function reportesActionMenuKeyboard(role: Role): InlineKeyboardMarkup {
	const buttons: InlineKeyboardButton[] = [];
	if (hasRole(role, ACTION_ROLE.listar)) buttons.push(button('Listar reportes', encodeCb(['rl'])));
	if (hasRole(role, ACTION_ROLE.editar)) buttons.push(button('Actualizar reporte', encodeCb(['ru'])));
	if (hasRole(role, ACTION_ROLE.crear)) buttons.push(button('Crear reporte', encodeCb(['rn'])));
	return keyboard([...chunk(buttons, 2), [button('◀ Menú', encodeCb(['m']))]]);
}

// Stock de Consumibles' own action selector, same shape. "Agregar stock" is
// editor+, gated via ACTION_ROLE.crear since it's a create-shaped action
// (manually seeding pre-existing inventory).
function stockActionMenuKeyboard(role: Role): InlineKeyboardMarkup {
	const buttons: InlineKeyboardButton[] = [];
	if (hasRole(role, ACTION_ROLE.listar)) buttons.push(button('Listar', encodeCb(['kl'])));
	if (hasRole(role, ACTION_ROLE.crear)) buttons.push(button('Agregar stock', encodeCb(['kg'])));
	// Consuming stock is edit-shaped (same gate as the su/sc confirm it leads to).
	if (hasRole(role, ACTION_ROLE.editar)) buttons.push(button('Instalar tóner', encodeCb(['ki'])));
	// Inventory-error correction (signed delta + motivo) -- edit-shaped, same gate.
	if (hasRole(role, ACTION_ROLE.editar)) buttons.push(button('Ajustar stock', encodeCb(['kj'])));
	return keyboard([...chunk(buttons, 2), [button('◀ Menú', encodeCb(['m']))]]);
}

/** Role a 'stock' flow needs: Instalar tóner and Ajustar stock are edit-shaped
 * (editar); the original Agregar stock flow (no stockAccion) is create-shaped. */
function stockAccionRole(stockAccion: FlowState['stockAccion']): Role {
	return stockAccion === 'instalar' || stockAccion === 'ajustar' ? ACTION_ROLE.editar : ACTION_ROLE.crear;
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

// "Label: value" lines for the given subset of a domain's fields, looked up
// by each field's own column index (not its position in the subset). A blank
// cell renders as "Label: " -- and so does one Sheets left off the end of a
// short row (it omits trailing empty cells), rather than "Label: undefined".
function fieldLines(domain: DomainConfig, row: string[], include: (field: DomainConfig['fields'][number]) => boolean): string {
	return domain.fields
		.map((field, index) => ({ field, value: row[index] ?? '' }))
		.filter(({ field }) => include(field))
		.map(({ field, value }) => `${field.label}: ${value}`)
		.join('\n');
}

async function sendConsultarCard(env: Env, chatId: number, domain: DomainConfig, found: FoundRow, role: Role, prefix?: string) {
	const key = keyOf(domain, found.row);
	// Extra (view-only detail) fields stay off the card, behind "Ver más".
	const fields = fieldLines(domain, found.row, (f) => !f.extra);
	const text = prefix ? `${prefix}\n\n${fields}` : fields;
	// Only offer the Editar shortcut to a role that could actually use it.
	const rows = [
		...(hasRole(role, ACTION_ROLE.editar) ? [[button('✏️ Editar', encodeCb(['v', domain.letter, key]))]] : []),
		// Ver más is consultar-level (viewer+), so every role that can see the card gets it.
		...(domain.fields.some((f) => f.extra) ? [[button('➕ Ver más', encodeCb(['vm', domain.letter, key]))]] : []),
		menuButtonRow(),
	];
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: keyboard(rows) });
}

// "Ver más": the card's extra fields, sent as a new message (the card stays
// above it for reference). Looked up by exact key -- the callback carries the
// row's key (No. Control for equipo), same as the card's Editar shortcut.
async function handleVerMas(env: Env, chatId: number, domain: DomainConfig, key: string): Promise<void> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, key);
	if (!found) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key), { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}
	const text = `${domain.label} ${key} — más detalles:\n\n${fieldLines(domain, found.row, (f) => f.extra === true)}`;
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, {
		reply_markup: keyboard([[button('◀ Volver', encodeCb(['c', domain.letter, key]))], menuButtonRow()]),
	});
}

/** Splits a consultar query into 1+ identifiers -- comma-separated only (e.g.
 * "EQ-01, EQ-05"), so a batch of many equipos/servidores/impresoras can be
 * looked up in one message without caring whether each one is a name, an
 * IP/octeto, or a # de control. Whitespace alone does NOT split: a name
 * search is often multiple words ("Juan Pérez"), so treating any space as a
 * separator would silently break it into two bogus single-word searches. A
 * single token (the common case, comma or not) is unaffected -- see
 * handleConsultar's early-return for keys.length <= 1. */
function splitConsultarKeys(key: string): string[] {
	return key
		.split(',')
		.map((k) => k.trim())
		.filter(Boolean);
}

async function handleConsultar(env: Env, chatId: number, domain: DomainConfig, key: string | undefined, role: Role) {
	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('consultar', domain.id)} <clave>.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const keys = splitConsultarKeys(key);

	if (keys.length <= 1) {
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
		return;
	}

	// 2+ keys: one fetchRows instead of one per key, then the exact same
	// tiered matching (matchIdentifier) run against that same snapshot for
	// each key -- results are unioned (deduplicated by row key) rather than
	// shown one reply per key, same "similar a la actual" shape the user
	// asked for as today's single-key ambiguous list.
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);
	const withRowNumbers = rows.map((row, index) => ({ rowNumber: index + 2, row }));

	const notFoundKeys: string[] = [];
	const seenKeys = new Set<string>();
	const matchedRows: FoundRow[] = [];
	for (const k of keys) {
		const resolution = matchIdentifier(domain, withRowNumbers, k);
		if (resolution.kind === 'not-found') {
			notFoundKeys.push(k);
			continue;
		}
		const found = resolution.kind === 'found' ? [resolution.row] : resolution.matches;
		for (const f of found) {
			const rowKey = keyOf(domain, f.row);
			if (seenKeys.has(rowKey)) continue;
			seenKeys.add(rowKey);
			matchedRows.push(f);
		}
	}

	const notFoundLine = notFoundKeys.length > 0 ? `No encontré ${domain.label.toLowerCase()} con: ${notFoundKeys.join(', ')}.` : '';

	if (matchedRows.length === 0) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, notFoundText(domain, key), { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}

	if (matchedRows.length === 1) {
		await sendConsultarCard(env, chatId, domain, matchedRows[0], role, notFoundLine || undefined);
		return;
	}

	const header = `${notFoundLine ? `${notFoundLine}\n` : ''}Encontré ${matchedRows.length} coincidencias para "${key}":`;
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, header, { reply_markup: ambiguousMatchesKeyboard(domain, matchedRows) });
}

async function handleEditar(env: Env, chatId: number, domain: DomainConfig, parts: string[], role: Role) {
	if (!hasRole(role, ACTION_ROLE.editar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const key = parts[1];

	if (!key) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Uso: ${aliasFor('editar', domain.id)} <clave>.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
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

	const realKey = keyOf(domain, resolution.row.row);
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
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Cancelé la edición pendiente de ${existing.key}.${existing.fieldId}.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
	}

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'edit',
		domain: domain.id,
		key,
		fieldId,
		chatId,
		promptMessageId: 0,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};

	const choices = await editChoicesFor(env, domain, field);
	if (choices.length > 0) {
		const optionRows = chunk(
			choices.map((choice, index) => button(choice, encodeCb(['ev', String(index)]))),
			2,
		);
		const otherRow = field.id === 'direccion' ? [[button('✏️ Escribir otra', encodeCb(['ew']))]] : [];
		const response = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Elige el nuevo valor de ${field.label} para ${key}:`, {
			reply_markup: keyboard([...optionRows, ...otherRow, [button('❌ Cancelar', encodeCb(['x']))]]),
		});
		await putFlow(env.FLOW_KV, userId, { ...flow, editChoices: choices, promptMessageId: await extractSentMessageId(response) });
		return;
	}

	await sendEditValuePrompt(env, userId, chatId, flow);
}

const IMPRESORA_TIPOS = ['B/N', 'COLOR'];

/** Fields whose value should be picked, not typed, to avoid typos: impresora
 * Tipo (drives how many toner values are asked) and any Dirección (drives the
 * Listar-by-Dirección picker), offered from the direcciones already on record.
 * An empty list means "free text" (also the fallback when no Dirección exists yet). */
async function editChoicesFor(env: Env, domain: DomainConfig, field: FieldDef): Promise<string[]> {
	if (domain.id === 'impresora' && field.id === 'tipo') return IMPRESORA_TIPOS;
	if (field.id !== 'direccion') return [];

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);
	const index = domain.fields.indexOf(field);
	const values = new Set(rows.map((row) => (row[index] ?? '').trim()).filter(Boolean));
	return [...values].sort((a, b) => a.localeCompare(b, 'es'));
}

async function sendEditValuePrompt(env: Env, userId: string, chatId: number, flow: FlowState): Promise<void> {
	const field = DOMAINS[flow.domain].fields.find((f) => f.id === flow.fieldId)!;
	const response = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Escribe el nuevo valor de ${field.label} para ${flow.key}:`, {
		reply_markup: { force_reply: true },
	});
	await putFlow(env.FLOW_KV, userId, { ...flow, promptMessageId: await extractSentMessageId(response) });
}

/** Stores the new value and shows the current -> new summary with Confirmar/Cancelar. */
async function showEditSummary(env: Env, userId: string, chatId: number, flow: FlowState, newValue: string): Promise<void> {
	const domain = DOMAINS[flow.domain];
	const field = domain.fields.find((f) => f.id === flow.fieldId)!;

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const found = await findRowByKey(accessToken, env.SHEET_ID, domain, flow.key);
	const currentValue = found ? (found.row[domain.fields.indexOf(field)] ?? '') : '';

	await putFlow(env.FLOW_KV, userId, { ...flow, value: newValue });

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `${field.label}: ${currentValue || '(vacío)'} → ${newValue}`, {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

/** 'ev' tap: one of the options offered by handleFieldPick. */
async function handleEditChoiceTap(env: Env, callbackQuery: any, index: number): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	const choice = flow?.kind === 'edit' ? flow.editChoices?.[index] : undefined;
	if (!flow || choice === undefined) return { text: EDIT_EXPIRED, show_alert: true };
	await showEditSummary(env, userId, chatId, flow, choice);
	return undefined;
}

/** 'ew' tap ("Escribir otra"): same edit, but typed. */
async function handleEditWriteOtherTap(env: Env, callbackQuery: any): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'edit') return { text: EDIT_EXPIRED, show_alert: true };
	await sendEditValuePrompt(env, userId, chatId, flow);
	return undefined;
}

function cancelMessageFor(kind: FlowKind | undefined): string {
	// undefined only happens when there's no FlowState at all to describe --
	// e.g. tapping ❌ Cancelar on a picker screen reached *after* the ip-step's
	// FlowState was already cleared (stockAgregarColorKeyboard,
	// reportesCrearMotivoKeyboard). Don't fall through to the 'edit' default
	// below, which would wrongly say "Edición cancelada." for a creation pick.
	if (kind === undefined) return 'Cancelado.';
	if (kind === 'create' || kind === 'toner' || kind === 'stock' || kind === 'reporteCrear' || kind === 'equipoCrear')
		return 'Creación cancelada.';
	if (kind === 'delete') return 'Eliminación cancelada.';
	if (kind === 'reporte') return 'Actualización cancelada.';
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

// Equipos' Crear is its own guided flow (kind 'equipoCrear'), separate from
// ip-libre's single-prompt Crear above -- startCrear routes each domain's
// "Crear" button / /n<letter> alias to the right one:
//   1. inline Área picker (equipoCrearStage 'area', kind 'ea' carrying the
//      EQUIPO_AREAS prefix) -- the tap assigns the next No. Control for that
//      prefix (MAX + 1, see equipoControl.ts) and shows it; nobody types it.
//   2. force_reply for the Usuario (stage 'usuario') -- rejected if empty.
//   3. inline picker of every IP in IPs Libres (stage 'ip', paginated like
//      Listar, kinds 'ei' to pick / 'ep' to page). An empty IPs Libres ends the
//      flow right there -- there's nothing to assign.
//   4. Confirmar/Cancelar, same shared 'y'/'x' as every other guided flow.
//      The No. Control is recomputed right before the write, so two people
//      creating in the same área at once can't both get the same number.
// DIRECCION is learned from the área's existing rows (see pickDireccion);
// MAC/Hostname/Subdirección are left blank, filled later via Editar.
const EQUIPO_AREA_PROMPT = 'Elige el área del nuevo equipo:';
const EQUIPO_USUARIO_PROMPT = 'Escribe el Usuario del nuevo equipo:';

async function startCrear(env: Env, userId: string, chatId: number, domain: DomainConfig, role: Role): Promise<void> {
	if (domain.id === 'equipo') {
		await handleEquipoCrearPrompt(env, userId, chatId, role);
	} else {
		await handleCrearPrompt(env, userId, chatId, domain, role);
	}
}

/** The No. Control to assign and the DIRECCION to write for a new equipo of
 * `area`, both derived from Inventario Equipos' current rows. */
function equipoCrearAssignment(rows: string[][], area: EquipoArea): { noControl: string; direccion: string } {
	const domain = DOMAINS.equipo;
	const direccionIndex = domain.fields.findIndex((f) => f.id === 'direccion');
	const entries = rows.map((row) => ({ noControl: keyOf(domain, row), direccion: row[direccionIndex] ?? '' }));
	return {
		noControl: nextNoControl(
			area.prefix,
			entries.map((entry) => entry.noControl),
		),
		direccion: pickDireccion(area, entries),
	};
}

async function handleEquipoCrearPrompt(env: Env, userId: string, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.crear)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	// One área per row: the full labels ("DOPS — Operaciones y Soporte") are too long to sit two abreast without Telegram truncating them.
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, EQUIPO_AREA_PROMPT, {
		reply_markup: keyboard([
			...EQUIPO_AREAS.map((area) => [button(`${area.prefix} — ${area.short}`, encodeCb(['ea', area.prefix]))]),
			[button('❌ Cancelar', encodeCb(['x']))],
			menuButtonRow(),
		]),
	});
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'equipoCrear',
		domain: 'equipo',
		key: '',
		equipoCrearStage: 'area',
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

async function handleEquipoCrearAreaTap(env: Env, callbackQuery: any, prefix: string): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	const area = findEquipoArea(prefix);
	// A tap on an old picker (flow gone or already past this step) or a forged
	// prefix both just bounce -- the área is only ever chosen once per flow.
	if (flow?.kind !== 'equipoCrear' || flow.equipoCrearStage !== 'area' || !area) {
		return { text: EDIT_EXPIRED, show_alert: true };
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, DOMAINS.equipo);
	const { noControl } = equipoCrearAssignment(rows, area);

	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No. Control asignado: ${noControl}\n${EQUIPO_USUARIO_PROMPT}`, {
		reply_markup: { force_reply: true },
	});
	const promptMessageId = await extractSentMessageId(promptResponse);
	await putFlow(env.FLOW_KV, userId, {
		...flow,
		key: noControl,
		equipoCrearArea: area.prefix,
		equipoCrearStage: 'usuario',
		promptMessageId,
	});
	return undefined;
}

/** One page of the IP picker (same 10/page + ⏮◀▶⏭ shape as buildListarPage),
 * or null when IPs Libres has no rows at all. Each IP button carries only the
 * IP itself (kind 'ei') -- No. Control/Usuario already live in FlowState, so
 * callback_data stays far below encodeCb's 64-byte limit. */
async function buildEquipoIpPickerPage(
	env: Env,
	flow: FlowState,
	page: number,
): Promise<{ text: string; markup: InlineKeyboardMarkup } | null> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, DOMAINS['ip-libre']);
	const ips = rows.map((row) => keyOf(DOMAINS['ip-libre'], row).trim()).filter(Boolean);
	if (ips.length === 0) return null;

	const totalPages = Math.ceil(ips.length / PAGE_SIZE);
	const currentPage = Math.min(Math.max(page, 1), totalPages);
	const start = (currentPage - 1) * PAGE_SIZE;
	const ipButtons = ips.slice(start, start + PAGE_SIZE).map((ip) => button(ip, encodeCb(['ei', ip])));

	const navRow = [];
	if (currentPage > 2) navRow.push(button('⏮', encodeCb(['ep', '1'])));
	if (currentPage > 1) navRow.push(button('◀', encodeCb(['ep', String(currentPage - 1)])));
	if (currentPage < totalPages) navRow.push(button('▶', encodeCb(['ep', String(currentPage + 1)])));
	if (currentPage < totalPages - 1) navRow.push(button('⏭', encodeCb(['ep', String(totalPages)])));

	const pageLine = totalPages > 1 ? ` (página ${currentPage} de ${totalPages})` : '';
	const text = `Elige la IP para el equipo ${flow.key} (${flow.equipoCrearUsuario})${pageLine}:`;
	return {
		text,
		markup: keyboard([
			...chunk(ipButtons, 2),
			...(navRow.length > 0 ? [navRow] : []),
			[button('❌ Cancelar', encodeCb(['x']))],
			menuButtonRow(),
		]),
	};
}

async function handleEquipoCrearUsuarioReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const usuario = text.trim();
	if (!usuario) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Escribe el Usuario del nuevo equipo.');
		return;
	}

	const nextFlow: FlowState = { ...flow, equipoCrearStage: 'ip', equipoCrearUsuario: usuario };
	const picker = await buildEquipoIpPickerPage(env, nextFlow, 1);
	if (!picker) {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			'No hay IPs libres disponibles. Agrega una en IP Libre → Crear y vuelve a intentarlo.',
			{
				reply_markup: keyboard([menuButtonRow()]),
			},
		);
		return;
	}

	const pickerResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, picker.text, { reply_markup: picker.markup });
	// promptMessageId now points at the picker, so a late reply to the Usuario
	// prompt is ignored as superseded rather than re-captured.
	const promptMessageId = await extractSentMessageId(pickerResponse);
	await putFlow(env.FLOW_KV, userId, { ...nextFlow, promptMessageId });
}

/** The pending equipoCrear flow waiting on an IP pick, or null if there isn't one (expired, or some other flow). */
async function getEquipoCrearIpFlow(env: Env, userId: string): Promise<FlowState | null> {
	const flow = await getFlow(env.FLOW_KV, userId);
	return flow?.kind === 'equipoCrear' && flow.equipoCrearStage === 'ip' ? flow : null;
}

async function handleEquipoCrearIpPageTap(env: Env, callbackQuery: any, page: number): Promise<Alert> {
	const flow = await getEquipoCrearIpFlow(env, String(callbackQuery.from.id));
	if (!flow) return { text: EDIT_EXPIRED, show_alert: true };

	const picker = await buildEquipoIpPickerPage(env, flow, page);
	if (!picker) return { text: 'Ya no hay IPs libres disponibles.', show_alert: true };

	await editMessageText(env.TELEGRAM_BOT_TOKEN, callbackQuery.message.chat.id, callbackQuery.message.message_id, picker.text, {
		reply_markup: picker.markup,
	});
	return undefined;
}

// Tapping an IP only records the choice -- whether it's still free (and not
// already on another equipo) is re-checked at confirm time, right before the
// write, since that's the only check that can't go stale.
async function handleEquipoCrearIpTap(env: Env, callbackQuery: any, ip: string): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getEquipoCrearIpFlow(env, userId);
	if (!flow) return { text: EDIT_EXPIRED, show_alert: true };

	const area = findEquipoArea(flow.equipoCrearArea ?? '');
	if (!area) return { text: EDIT_EXPIRED, show_alert: true };

	// Re-derived from fresh rows (rather than reusing flow.key) so the summary
	// shows what Confirmar will actually write, even if another equipo of the
	// same área was added while this user was typing the Usuario.
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, DOMAINS.equipo);
	const { noControl, direccion } = equipoCrearAssignment(rows, area);
	await putFlow(env.FLOW_KV, userId, { ...flow, key: noControl, value: ip });

	const lines = [
		'¿Agregar este equipo?',
		`Área: ${area.prefix} — ${area.name}`,
		`Dirección: ${direccion}`,
		`No. Control: ${noControl}`,
		`Usuario: ${flow.equipoCrearUsuario}`,
		`IP: ${ip}`,
	];
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join('\n'), {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
	return undefined;
}

async function handleConfirmEquipoCrear(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	const domain = DOMAINS.equipo;
	const shownNoControl = flow.key;
	const usuario = flow.equipoCrearUsuario!;
	const ip = flow.value!;
	const area = findEquipoArea(flow.equipoCrearArea ?? '');
	if (!area) {
		// Only a flow saved before the Área step existed can lack it -- there's
		// no prefix to number from, so make the user start over.
		await clearFlow(env.FLOW_KV, userId);
		return { text: EDIT_EXPIRED, show_alert: true };
	}
	const restartRows = () => keyboard([[button('➕ Crear equipo', encodeCb(['a', aliasFor('crear', domain.id)]))], menuButtonRow()]);

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	// Race: someone else may have taken this IP (or deleted it) since the picker was shown.
	const freeIp = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS['ip-libre'], ip);
	if (!freeIp) {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `La IP ${ip} ya no está en IPs libres. Vuelve a empezar.`, {
			reply_markup: restartRows(),
		});
		return undefined;
	}

	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);
	const ipIndex = domain.fields.findIndex((f) => f.id === 'ip');
	// Race: recomputed from these just-read rows rather than trusting the
	// number shown earlier -- if someone else took it meanwhile, this simply
	// moves on to the next free one (MAX + 1) instead of writing a duplicate.
	const { noControl, direccion } = equipoCrearAssignment(rows, area);
	const ipOwner = rows.find((row) => (row[ipIndex] ?? '').trim() === ip);
	if (ipOwner) {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`La IP ${ip} ya está asignada al equipo ${keyOf(domain, ipOwner).trim()}. Vuelve a empezar.`,
			{ reply_markup: restartRows() },
		);
		return undefined;
	}

	// Built from domain.fields so every value lands in its own column no
	// matter how the tab orders them (No. Control is the LAST column here).
	const captured: Record<string, string> = { usuario, ip, direccion, 'no-control': noControl };
	const values = domain.fields.map((f) => captured[f.id] ?? '');
	// Appended after the last data row: unlike IPs Libres (kept sorted by
	// findInsertionIndex), Inventario Equipos has no ordering to preserve.
	await insertRow(accessToken, env.SHEET_ID, domain, rows.length + 2, values);
	// Only free the IP once the equipo row is safely written -- a failure above
	// throws before this, leaving the IP still listed as free.
	await deleteRow(accessToken, env.SHEET_ID, DOMAINS['ip-libre'], freeIp.rowNumber);
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'crear',
		domain: domain.id,
		key: noControl,
		detail: `Usuario: ${usuario}, IP: ${ip} (tomada de IPs libres), Dirección: ${direccion}`,
	});
	await clearFlow(env.FLOW_KV, userId);
	let doneText = `Agregué el equipo ${noControl} (${usuario}) con IP ${ip}.`;
	if (noControl !== shownNoControl) {
		doneText += `\nNota: el No. Control ${shownNoControl} ya lo tomó otro equipo, así que se asignó ${noControl}.`;
	}
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, doneText, {
		reply_markup: keyboard([menuButtonRow()]),
	});
	return undefined;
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
 * Matches a user-typed identifier against an already-fetched set of rows.
 * People reach for whichever identifier they already have in front of them --
 * the key, an IP (full or last octet), a "# Control" number, or a name -- so
 * this tries progressively fuzzier criteria until exactly one match survives:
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
 *
 * Kept separate from resolveIdentifier (which fetches) so a multi-key
 * consultar query can fetch once and match every key against that same
 * snapshot, rather than one fetchRows per key -- see handleConsultar.
 */
function matchIdentifier(domain: DomainConfig, withRowNumbers: FoundRow[], input: string): IdentifierResolution {
	const trimmed = input.trim();

	const ipIndex = domain.fields.findIndex((f) => f.id === 'ip');
	const noControlIndex = domain.fields.findIndex((f) => f.id === 'no-control');
	const identifierIndexes = [...new Set([keyIndexOf(domain), ipIndex, noControlIndex].filter((i) => i !== -1))];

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

async function resolveIdentifier(accessToken: string, sheetId: string, domain: DomainConfig, input: string): Promise<IdentifierResolution> {
	const { rows } = await fetchRows(accessToken, sheetId, domain);
	const withRowNumbers = rows.map((row, index) => ({ rowNumber: index + 2, row }));
	return matchIdentifier(domain, withRowNumbers, input);
}

function ambiguousMatchesKeyboard(domain: DomainConfig, matches: FoundRow[]): InlineKeyboardMarkup {
	const rows = matches.map(({ row }) => [button(domain.listLabel(row), encodeCb(['c', domain.letter, keyOf(domain, row)]))]);
	return keyboard([...rows, menuButtonRow()]);
}

/** Where an ambiguous-printer pick ('ap') resumes: Toner Crear, Toner Listar,
 * Stock Agregar/Instalar, Reportes Crear, Reportes Actualizar. */
type AmbiguousPrinterContext = 'tc' | 'tl' | 'k' | 'rn' | 'ru';

// An ambiguous identifier (e.g. a last octet shared by two printers) used to
// end the flow with "Escribe la IP completa", forcing a restart -- now the
// matches are tappable and the flow (if any) stays alive.
async function sendAmbiguousPrinters(
	env: Env,
	chatId: number,
	ctx: AmbiguousPrinterContext,
	input: string,
	matches: FoundRow[],
): Promise<void> {
	const rows = matches.map(({ row }) => [button(DOMAINS.impresora.listLabel(row), encodeCb(['ap', ctx, row[0].trim()]))]);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Hay ${matches.length} impresoras que coinciden con "${input}". Elige una:`, {
		reply_markup: keyboard([...rows, menuButtonRow()]),
	});
}

/** 'ap' tap: re-runs the step that hit the ambiguity with the picked printer's
 * full IP, which resolves exactly. Flow-backed steps require that flow to still
 * be at its printer step; role checks stay inside each step's own handler. */
async function handleAmbiguousPrinterTap(env: Env, callbackQuery: any, ctx: string, ip: string, role: Role): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;

	if (ctx === 'tl') {
		await handleTonerListarReply(env, chatId, ip, role);
		return undefined;
	}
	if (ctx === 'ru') {
		await handleReportesActualizarReply(env, userId, chatId, ip, role);
		return undefined;
	}

	const flow = await getFlow(env.FLOW_KV, userId);
	if (ctx === 'tc' && flow?.kind === 'toner' && flow.tonerStage === 'ip') {
		await handleTonerIpReply(env, userId, chatId, flow, ip, role);
		return undefined;
	}
	// stockAjusteColor set means the Ajustar flow is already past its printer step.
	if (ctx === 'k' && flow?.kind === 'stock' && !flow.stockAjusteColor) {
		if (!hasRole(role, stockAccionRole(flow.stockAccion))) return insufficientRoleAlert();
		await handleStockAgregarReply(env, userId, chatId, flow, ip);
		return undefined;
	}
	if (ctx === 'rn' && flow?.kind === 'reporteCrear' && flow.reporteCrearStage === 'ip') {
		await handleReportesCrearIpReply(env, userId, chatId, flow, ip, role);
		return undefined;
	}
	return { text: EDIT_EXPIRED, show_alert: true };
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
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}
	if (resolution.kind === 'ambiguous') {
		// Keep the flow: tapping one of the printers continues it (kind 'ap').
		await sendAmbiguousPrinters(env, chatId, 'tc', input, resolution.matches);
		return;
	}

	const found = resolution.row;
	const ip = found.row[0];
	const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
	// Unset/anything but "COLOR" is treated as B/N -- the TIPO seed may not
	// have reached every printer yet, and defaulting to the smaller prompt
	// (NEGRO only) is the safe fallback.
	const tonerTipo: 'B/N' | 'COLOR' = (found.row[tipoIndex] ?? '').trim().toUpperCase() === 'COLOR' ? 'COLOR' : 'B/N';

	const now = Date.now();
	const nextFlow: FlowState = {
		v: 1,
		kind: 'toner',
		domain: 'impresora',
		key: ip,
		tonerStage: 'values',
		tonerTipo,
		chatId,
		promptMessageId: 0,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	// B/N also accepts "bien"/"bajo": some real B/N units only ever display a
	// qualitative status, never a percentage -- offered as buttons so it never
	// has to be typed. Sent before the prompt so the force_reply box stays open.
	if (tonerTipo === 'B/N') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, TONER_BN_STATUS_TEXT, { reply_markup: tonerBnStatusKeyboard() });
	}
	await sendTonerValuePrompt(env, userId, chatId, nextFlow, []);
}

/** A NEGRO reading is normally a 0-100 percentage, but some real B/N units
 * only ever display a qualitative status instead of a number -- "bajo"
 * behaves as an automatic low-toner flag (same as <=20%), "bien" as no
 * flag. */
type NegroLevel = number | 'bien' | 'bajo';

/** Parses+validates the values reply: 1 value (B/N -- an integer 0-100, or
 * the literal "bien"/"bajo") or 4 space-separated integers (COLOR), each
 * 0-100. Returns null (reject, no write, no flow change) on any shape or
 * range violation. */
function parseTonerValues(text: string, tonerTipo: 'B/N' | 'COLOR'): NegroLevel[] | null {
	const parts = text.trim().split(/\s+/);
	const expectedCount = tonerTipo === 'COLOR' ? 4 : 1;
	if (parts.length !== expectedCount) return null;

	if (tonerTipo === 'B/N') {
		const status = parts[0].toLowerCase();
		if (status === 'bien' || status === 'bajo') return [status];
	}

	const numbers = parts.map(Number);
	if (numbers.some((n) => !Number.isInteger(n) || n < 0 || n > 100)) return null;

	return numbers;
}

function negroDisplay(negro: NegroLevel): string {
	return typeof negro === 'number' ? `${negro}%` : negro;
}

const TONER_BN_STATUS_TEXT = '¿La impresora no muestra un número? Elige cómo se ve el tóner:';

function tonerBnStatusKeyboard(): InlineKeyboardMarkup {
	return keyboard([[button('Bien', encodeCb(['tb', 'bien'])), button('Bajo', encodeCb(['tb', 'bajo']))]]);
}

/** One color per prompt (Negro, then Azul/Rosa/Amarillo for COLOR), with what
 * was already captured shown above it -- typing four space-separated numbers
 * in a fixed order was the main source of capture mistakes. */
function tonerValuePromptText(tonerTipo: 'B/N' | 'COLOR', done: number[]): string {
	const { label } = TONER_COLOR_LABELS[done.length];
	const step = tonerTipo === 'COLOR' ? `${label} (${done.length + 1} de 4)` : label;
	const ask = `${step}: escribe el % de tóner que marca la impresora (del 0 al 100).\nEjemplo: 80`;
	const progress = done.map((value, i) => `${TONER_COLOR_LABELS[i].label}: ${value}% ✓`);
	return progress.length > 0 ? `${progress.join('\n')}\n\n${ask}` : ask;
}

async function sendTonerValuePrompt(env: Env, userId: string, chatId: number, flow: FlowState, done: number[]): Promise<void> {
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, tonerValuePromptText(flow.tonerTipo!, done), {
		reply_markup: { force_reply: true },
	});
	const promptMessageId = await extractSentMessageId(promptResponse);
	await putFlow(env.FLOW_KV, userId, {
		...flow,
		promptMessageId,
		tonerParcial: done.length > 0 ? done.join(' ') : undefined,
		value: undefined,
	});
}

/** A single 0-100 integer, tolerating spaces and a trailing "%" ("80 %"). */
function parseTonerPercent(text: string): number | null {
	const match = text.trim().match(/^(\d{1,3})\s*%?$/);
	if (!match) return null;
	const value = Number(match[1]);
	return value <= 100 ? value : null;
}

/** Stores the complete reading in `value` and shows the Confirmar/Cancelar summary. */
async function showTonerSummary(env: Env, userId: string, chatId: number, flow: FlowState, valueText: string): Promise<void> {
	const tonerTipo = flow.tonerTipo!;
	const [negro, azul, rosa, amarillo] = parseTonerValues(valueText, tonerTipo)!;
	await putFlow(env.FLOW_KV, userId, { ...flow, tonerParcial: undefined, value: valueText });

	const lines = [`Negro: ${negroDisplay(negro)}`];
	if (tonerTipo === 'COLOR') lines.push(`Azul: ${azul}%`, `Rosa: ${rosa}%`, `Amarillo: ${amarillo}%`);

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Registrar esta lectura para ${flow.key}?\n${lines.join('\n')}`, {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

async function handleTonerValuesReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const input = text.trim();

	if (flow.tonerTipo === 'B/N') {
		const status = input.toLowerCase();
		if (status === 'bien' || status === 'bajo') {
			await showTonerSummary(env, userId, chatId, flow, status);
			return;
		}
		const value = parseTonerPercent(input);
		if (value === null) {
			await sendMessage(
				env.TELEGRAM_BOT_TOKEN,
				chatId,
				`"${input}" no es un valor válido. Escribe un número del 0 al 100 (ejemplo: 80), o usa los botones Bien / Bajo.`,
			);
			await sendTonerValuePrompt(env, userId, chatId, flow, []);
			return;
		}
		await showTonerSummary(env, userId, chatId, flow, String(value));
		return;
	}

	const done = flow.tonerParcial ? flow.tonerParcial.split(' ').map(Number) : [];
	// Old habit: all four values in one line at the first step still works.
	if (done.length === 0 && parseTonerValues(input, 'COLOR')) {
		await showTonerSummary(env, userId, chatId, flow, input.split(/\s+/).join(' '));
		return;
	}

	const value = parseTonerPercent(input);
	if (value === null) {
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`"${input}" no es un valor válido. Escribe solo un número del 0 al 100, por ejemplo 80.`,
		);
		await sendTonerValuePrompt(env, userId, chatId, flow, done);
		return;
	}

	const next = [...done, value];
	if (next.length < 4) {
		await sendTonerValuePrompt(env, userId, chatId, flow, next);
		return;
	}
	await showTonerSummary(env, userId, chatId, flow, next.join(' '));
}

/** Bien/Bajo button tap on a B/N printer's value step -- same summary as typing it. */
async function handleTonerBnStatusTap(env: Env, callbackQuery: any, status: 'bien' | 'bajo'): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'toner' || flow.tonerStage !== 'values' || flow.tonerTipo !== 'B/N') {
		return { text: EDIT_EXPIRED, show_alert: true };
	}
	await showTonerSummary(env, userId, chatId, flow, status);
	return undefined;
}

async function handleFlowReply(env: Env, userId: string, chatId: number, message: any, role: Role): Promise<void> {
	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, EDIT_EXPIRED, { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}
	if (flow.promptMessageId !== message.reply_to_message.message_id) {
		// A reply to a superseded/unrelated prompt — ignored, no write, no reply.
		return;
	}

	if (isCancelWord(message.text as string)) {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, cancelMessageFor(flow.kind), { reply_markup: keyboard([menuButtonRow()]) });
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

	if (flow.kind === 'stock') {
		// Defense in depth, same reasoning as the create-kind re-check above.
		if (!hasRole(role, stockAccionRole(flow.stockAccion))) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
			return;
		}
		if (flow.stockAccion === 'ajustar' && flow.stockAjusteColor) {
			await handleStockAjusteReply(env, userId, chatId, flow, message.text as string);
			return;
		}
		await handleStockAgregarReply(env, userId, chatId, flow, message.text as string);
		return;
	}

	if (flow.kind === 'reporte') {
		// Defense in depth, same reasoning as the create-kind re-check above.
		if (!hasRole(role, ACTION_ROLE.editar)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
			return;
		}
		await handleReporteValueReply(env, userId, chatId, flow, message.text as string);
		return;
	}

	if (flow.kind === 'equipoCrear') {
		// Defense in depth, same reasoning as the create-kind re-check above.
		if (!hasRole(role, ACTION_ROLE.crear)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
			return;
		}
		if (flow.equipoCrearStage === 'usuario') {
			await handleEquipoCrearUsuarioReply(env, userId, chatId, flow, message.text as string);
		} else if (flow.equipoCrearStage === 'area') {
			// The Área step is a button picker too -- a typed área isn't a pick.
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Elige el área con los botones.');
		} else {
			// Stage 'ip' is a button picker -- a typed reply to it isn't an IP pick.
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Elige la IP con los botones.');
		}
		return;
	}

	if (flow.kind === 'reporteCrear') {
		if (flow.reporteCrearStage === 'ip') {
			await handleReportesCrearIpReply(env, userId, chatId, flow, message.text as string, role);
		} else {
			// Defense in depth, same reasoning as the create-kind re-check above.
			if (!hasRole(role, ACTION_ROLE.crear)) {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				return;
			}
			if (flow.reporteCrearStage === 'detalle') {
				await handleReportesCrearDetalleReply(env, userId, chatId, flow, message.text as string);
			} else {
				await handleReportesCrearNumeroReply(env, userId, chatId, flow, message.text as string, userLabelFor(message.from));
			}
		}
		return;
	}

	const domain = DOMAINS[flow.domain];
	const field = domain.fields.find((f) => f.id === flow.fieldId)!;
	const newValue = message.text as string;
	const trimmed = newValue.trim();

	if (domain.id === 'impresora' && field.id === 'tipo') {
		const tipo = IMPRESORA_TIPOS.find((t) => t === trimmed.toUpperCase());
		if (!tipo) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `"${trimmed}" no es un Tipo válido. Elige B/N o COLOR.`);
			return;
		}
		await showEditSummary(env, userId, chatId, flow, tipo);
		return;
	}

	if (field.id === 'ip') {
		if (!isValidIpv4(trimmed)) {
			await sendMessage(
				env.TELEGRAM_BOT_TOKEN,
				chatId,
				`"${trimmed}" no es una IP válida. Escribe una IP completa, por ejemplo 172.16.1.50.`,
			);
			await sendEditValuePrompt(env, userId, chatId, flow);
			return;
		}
		await showEditSummary(env, userId, chatId, flow, trimmed);
		return;
	}

	await showEditSummary(env, userId, chatId, flow, newValue);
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
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Agregué "${newIp}" a IPs libres.`, { reply_markup: keyboard([menuButtonRow()]) });
	return undefined;
}

// Color id <-> display label for the 4 toner channels -- lowercase ids match
// Stock/Reportes' COLOR column convention (Part 2's brief: "negro, azul,
// rosa, amarillo", structured/exact-matchable, never derived from free text).
const TONER_COLOR_LABELS: { id: string; label: string }[] = [
	{ id: 'negro', label: 'Negro' },
	{ id: 'azul', label: 'Azul' },
	{ id: 'rosa', label: 'Rosa' },
	{ id: 'amarillo', label: 'Amarillo' },
];

const MODELO_FIELD_INDEX = DOMAINS.impresora.fields.findIndex((f) => f.id === 'modelo');
const DIRECCION_FIELD_INDEX = DOMAINS.impresora.fields.findIndex((f) => f.id === 'direccion');

// Deliberately no "consume stock" button here: a low reading doesn't mean the
// cartridge was swapped yet, so stock is only deducted when the toner is
// actually installed, via Stock → Instalar tóner.
function stockFollowUpKeyboard(colorId: string, ip: string): InlineKeyboardMarkup {
	return keyboard([[button('Pedir al proveedor', encodeCb(['sp', colorId, ip]))], menuButtonRow()]);
}

/**
 * For each flagged (low) color, sends one short follow-up with a
 * "Pedir al proveedor" button: first line is this printer's own stock
 * ("Negro — stock disponible para este equipo: 2" / "… sin stock para este
 * equipo"), second line -- only when other printers of the same MODELO have
 * that color -- the compatible-stock suggestion. Stock de Consumibles is
 * fetched once for every flagged color.
 *
 * Wrapped per-color in try/catch: this runs after the toner reading has
 * already been successfully recorded and confirmed, so a failure here (e.g.
 * an unusually long MODELO overflowing encodeCb's 64-byte callback_data
 * limit) must never surface as a GENERIC_ERROR that makes an already-
 * successful confirmation look like it failed.
 */
async function sendLowStockFollowUps(
	env: Env,
	accessToken: string,
	chatId: number,
	ip: string,
	modelo: string,
	flaggedColorIds: string[],
): Promise<void> {
	if (!modelo) return;

	let stockRows: string[][];
	try {
		stockRows = await findAllStockUnits(accessToken, env.SHEET_ID);
	} catch (err) {
		console.error('Failed to read stock for low-toner follow-up:', ip, err);
		return;
	}

	for (const colorId of flaggedColorIds) {
		try {
			const label = TONER_COLOR_LABELS.find((c) => c.id === colorId)?.label ?? colorId;
			const { own, compatible } = stockForColor(stockRows, ip, modelo, colorId);
			const lines = [own > 0 ? `${label} — stock disponible para este equipo: ${own}` : `${label} — sin stock para este equipo`];
			if (compatible > 0) lines.push(`Sugerencia: stock compatible disponible (${modelo.trim()}): ${compatible}`);
			const text = lines.join('\n');
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: stockFollowUpKeyboard(colorId, ip) });
		} catch (err) {
			console.error('Failed to build low-stock follow-up:', ip, colorId, err);
		}
	}
}

async function handleConfirmToner(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	const ip = flow.key;
	const tonerTipo = flow.tonerTipo!;
	// Re-parse (rather than trust flow.value's raw text) -- same defense-in-
	// depth reasoning as every other confirm-step re-check in this file, and
	// the only place that knows how to tell "bien"/"bajo" apart from a plain
	// invalid string.
	const [negro, azul, rosa, amarillo] = parseTonerValues(flow.value!, tonerTipo)!;
	const isColor = tonerTipo === 'COLOR';

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	// This append IS the primary write (see toner.ts's logTonerReading doc
	// comment) -- unlike logAction, it's never wrapped/swallowed: a failure
	// here throws and is reported to the user via the caller's GENERIC_ERROR
	// alert, same as any other failed write in this file.
	// azul/rosa/amarillo are only ever "bien"/"bajo" for a B/N reading's NEGRO
	// (parseTonerValues never returns that shape for a COLOR reply's other 3
	// slots) -- the `as number` casts reflect that invariant, since the
	// destructure's static type (NegroLevel, shared with negro) can't express it.
	await logTonerReading(accessToken, env.SHEET_ID, {
		ip,
		negro,
		azul: isColor ? (azul as number) : undefined,
		rosa: isColor ? (rosa as number) : undefined,
		amarillo: isColor ? (amarillo as number) : undefined,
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

	const values: Record<string, NegroLevel | undefined> = {
		negro,
		azul: isColor ? azul : undefined,
		rosa: isColor ? rosa : undefined,
		amarillo: isColor ? amarillo : undefined,
	};
	const warnings: string[] = [];
	const flaggedColorIds: string[] = [];
	for (const { id, label } of TONER_COLOR_LABELS) {
		const value = values[id];
		if (value !== undefined && isLowToner(value, LOW_TONER_THRESHOLD)) {
			const detail = typeof value === 'number' ? `está en ${value}%` : 'está bajo';
			warnings.push(`⚠️ ${label} ${detail}, por debajo del umbral.`);
			flaggedColorIds.push(id);
		}
	}

	const base = `Registré la lectura de tóner de ${ip}.`;
	// "Agregar otra lectura" reuses the same 'tc' kind the Crear button/​/nt
	// already use to start this exact flow -- batches of many printers/toners
	// are the common case, so restarting shouldn't need a trip back to the menu.
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, warnings.length > 0 ? `${base}\n${warnings.join('\n')}` : base, {
		reply_markup: keyboard([[button('➕ Agregar otra lectura', encodeCb(['tc']))], menuButtonRow()]),
	});

	if (flaggedColorIds.length > 0) {
		// The MODELO row can't be carried across the KV-persisted ip-step ->
		// confirm-step boundary (only ip/tonerTipo are stored in FlowState, to
		// keep it small) -- re-resolve it once here and reuse it for every
		// flagged color in this one confirm call, same D5-style "never trust
		// stale cross-request state" reasoning used everywhere else in this file.
		const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
		const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';
		await sendLowStockFollowUps(env, accessToken, chatId, ip, modelo, flaggedColorIds);
	}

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
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Borré "${flow.key}" de IPs libres.`, { reply_markup: keyboard([menuButtonRow()]) });
	return undefined;
}

// Adds 1 unit to the (MODELO, COLOR) running count via addStock's upsert. No
// confirm step: tapping the color button is itself the confirmation, same
// "two-real-option choice doesn't need a redundant confirm" reasoning as
// handleStockUsarTap.
async function handleStockAgregarColorTap(env: Env, callbackQuery: any, colorId: string, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const userLabel = userLabelFor(callbackQuery.from);

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
	const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';

	await addStock(accessToken, env.SHEET_ID, { ip, modelo, color: colorId, cantidad: 1, fecha: todayInMexicoCity() });
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'crear',
		domain: 'stock',
		key: ip,
		detail: `Agregada 1 unidad de ${modelo} ${colorId}`,
	});
	// "Agregar otra unidad" reuses the 'kg' kind the Agregar stock button
	// already uses to start this exact flow -- same batching reasoning as
	// the toner reading confirm above.
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Agregué 1 unidad de ${modelo} ${colorId} a Stock de Consumibles (origen: ${ip}).`, {
		reply_markup: keyboard([[button('➕ Agregar otra unidad', encodeCb(['kg']))], menuButtonRow()]),
	});
}

async function handleConfirmReporte(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	const ip = flow.key;
	const rowNumber = flow.reporteRowNumber!;
	const color = flow.reporteColor!;
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);

	if (flow.reporteStage === 'editar') {
		return confirmReporteEditar(env, userId, chatId, flow, userLabel);
	}

	if (flow.reporteStage === 'numero') {
		// "Agregar # de reporte": only column H, no ESTADO/fecha change.
		const numeroReporte = flow.value!;
		const written = await recordNumeroReporte(accessToken, env.SHEET_ID, rowNumber, numeroReporte);
		await clearFlow(env.FLOW_KV, userId);
		if (!written) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Ese reporte ya tiene # de reporte o ya no está abierto. No cambié nada.', {
				reply_markup: keyboard([menuButtonRow()]),
			});
			return undefined;
		}
		await logAction(accessToken, env.SHEET_ID, {
			userId,
			userLabel,
			action: 'editar',
			domain: 'reportes',
			key: ip,
			detail: `# de reporte: ${numeroReporte}`,
		});
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Agregué el # de reporte ${numeroReporte} al reporte de ${ip}.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return undefined;
	}

	if (flow.reporteStage === 'levantamiento') {
		const numeroReporteProveedor = flow.value!;
		const fecha = todayInMexicoCity();
		await recordLevantamiento(accessToken, env.SHEET_ID, rowNumber, { fecha, numeroReporteProveedor });
		await logAction(accessToken, env.SHEET_ID, {
			userId,
			userLabel,
			action: 'editar',
			domain: 'reportes',
			key: ip,
			detail: `Levantamiento ${color}: # ${numeroReporteProveedor}`,
		});
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`Registré el levantamiento del reporte de ${ip} (${color}). # Reporte proveedor: ${numeroReporteProveedor}.`,
			{ reply_markup: keyboard([menuButtonRow()]) },
		);
		return undefined;
	}

	if (flow.reporteStage === 'entrega') {
		const fechaEntrega = flow.value!;

		await recordEntrega(accessToken, env.SHEET_ID, rowNumber, { fecha: fechaEntrega });
		await logAction(accessToken, env.SHEET_ID, {
			userId,
			userLabel,
			action: 'editar',
			domain: 'reportes',
			key: ip,
			detail: `Entrega ${color}: ${fechaEntrega}`,
		});

		// Close the loop back into Stock: +1 to this printer's own color count.
		const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
		const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';
		const direccion = printerFound?.row[DIRECCION_FIELD_INDEX] ?? '';
		await addStock(accessToken, env.SHEET_ID, { ip, modelo, color, cantidad: 1, fecha: fechaEntrega });

		await clearFlow(env.FLOW_KV, userId);

		// IP + DIRECCIÓN + fecha de entrega, to be hand-written on the physical box.
		const lines = [
			`Registré la entrega del reporte de ${ip} (${color}).`,
			`IP: ${ip}`,
			`Dirección: ${direccion || '(sin dirección registrada)'}`,
			`Fecha de entrega: ${fechaEntrega}`,
		];
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join('\n'), { reply_markup: keyboard([menuButtonRow()]) });
		return undefined;
	}

	if (flow.reporteStage === 'inicio') {
		const fecha = flow.value!;
		await recordInicio(accessToken, env.SHEET_ID, rowNumber, { fecha });
		await logAction(accessToken, env.SHEET_ID, {
			userId,
			userLabel,
			action: 'editar',
			domain: 'reportes',
			key: ip,
			detail: `Inicio: ${fecha}`,
		});
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Registré el inicio del reporte de ${ip}. Fecha: ${fecha}.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return undefined;
	}

	// cierre-observaciones: fecha de cierre was decided (and fixed) one stage
	// earlier -- see reporteFechaCierre's doc comment in state.ts.
	const fechaCierre = flow.reporteFechaCierre!;
	const observaciones = flow.value || undefined;
	await recordCierre(accessToken, env.SHEET_ID, rowNumber, { fecha: fechaCierre, observaciones });
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'editar',
		domain: 'reportes',
		key: ip,
		detail: `Cierre: ${fechaCierre}${observaciones ? ` — ${observaciones}` : ''}`,
	});
	await clearFlow(env.FLOW_KV, userId);
	const cierreObsLine = observaciones ? `\nObservaciones: ${observaciones}` : '';
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Registré el cierre del reporte de ${ip}. Fecha: ${fechaCierre}.${cierreObsLine}`, {
		reply_markup: keyboard([menuButtonRow()]),
	});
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

	// Defense in depth: 'y'/'x' serve edit/create/delete/toner/reporte/
	// reporteCrear/equipoCrear alike via this one shared confirm handler,
	// reached from several entry points that already checked role on the way
	// in (kind f/v for edit, the Crear prompt for create/toner, kind b for
	// delete, the Actualizar reporte flow for reporte, either motivo tap for
	// reporteCrear, the 'ei' IP pick for equipoCrear).
	// 'stock' only reaches here for Ajustar stock (stockAccion 'ajustar', 'y'
	// from its delta+motivo summary) -- Agregar/Instalar write from their own
	// buttons (handleStockAgregarColorTap / handleStockUsarConfirmTap).
	// Never trust that the entry point checked correctly -- re-derive the
	// required role from flow.kind here too, right before the real Sheets
	// write happens.
	let requiredRole: Role;
	if (flow.kind === 'delete') requiredRole = 'admin';
	else if (flow.kind === 'create' || flow.kind === 'toner' || flow.kind === 'reporteCrear' || flow.kind === 'equipoCrear')
		requiredRole = ACTION_ROLE.crear;
	else requiredRole = ACTION_ROLE.editar; // 'edit', 'reporte' and 'stock' (Ajustar)
	if (!hasRole(role, requiredRole)) {
		return insufficientRoleAlert();
	}

	if (flow.kind === 'stock') {
		if (flow.stockAccion !== 'ajustar' || !flow.stockAjusteColor || flow.stockAjusteDelta === undefined) {
			return { text: EDIT_EXPIRED, show_alert: true };
		}
		return handleConfirmStockAjuste(env, userId, chatId, flow, userLabel);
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
	if (flow.kind === 'reporteCrear') {
		return handleConfirmReportesCrear(env, userId, chatId, flow, userLabel);
	}
	if (flow.kind === 'equipoCrear') {
		return handleConfirmEquipoCrear(env, userId, chatId, flow, userLabel);
	}
	if (flow.kind === 'reporte') {
		return handleConfirmReporte(env, userId, chatId, flow, userLabel);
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
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Actualicé ${field.label} de ${flow.key} a "${flow.value}".`, {
		reply_markup: keyboard([menuButtonRow()]),
	});
	return undefined;
}

async function handleCancelFlow(env: Env, callbackQuery: any): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, cancelMessageFor(flow?.kind), { reply_markup: keyboard([menuButtonRow()]) });
}

// Listar's filter token (the optional 4th callback part after the page):
// absent = "Todas" (unfiltered), FILTER_BLANK_TOKEN = rows whose filter field
// is blank, otherwise the index of the value in filterValues()' sorted list.
// Trade-off: the raw value can't safely go in callback_data (direcciones are
// long and accented, easily past Telegram's 64-byte limit), so the index is
// re-resolved against a fresh fetch on every tap. If a value is added/removed
// between rendering the picker and tapping it the index can shift onto a
// neighboring value -- the resolved value is always printed in the list's
// header so a shift is visible, and an index past the end re-shows the picker.
const FILTER_BLANK_TOKEN = '-';
const LISTAR_PICKER_PROMPT = 'Elige una dirección:';
const LISTAR_BLANK_LABEL = '(Sin dirección)';

function filterFieldIndex(domain: DomainConfig): number {
	return domain.listFilterFieldId ? domain.fields.findIndex((f) => f.id === domain.listFilterFieldId) : -1;
}

/** Distinct non-blank (trimmed) values of the domain's list filter field, sorted for Spanish. */
function filterValues(rows: string[][], fieldIndex: number): string[] {
	const values = new Set(rows.map((row) => (row[fieldIndex] ?? '').trim()).filter(Boolean));
	return [...values].sort((a, b) => a.localeCompare(b, 'es'));
}

function buildListarPicker(domain: DomainConfig, rows: string[][], prefix?: string): { text: string; markup: InlineKeyboardMarkup } {
	const fieldIndex = filterFieldIndex(domain);
	const values = filterValues(rows, fieldIndex);
	const hasBlank = rows.some((row) => !(row[fieldIndex] ?? '').trim());

	// One value per row: direcciones are long enough that two per row would truncate.
	const valueRows = values.map((value, index) => [button(value, encodeCb(['l', domain.letter, '1', String(index)]))]);
	const rowsOut = [
		[button('Todas', encodeCb(['l', domain.letter, '1']))],
		...valueRows,
		...(hasBlank ? [[button(LISTAR_BLANK_LABEL, encodeCb(['l', domain.letter, '1', FILTER_BLANK_TOKEN]))]] : []),
		menuButtonRow(),
	];
	const text = prefix ? `${prefix} ${LISTAR_PICKER_PROMPT}` : LISTAR_PICKER_PROMPT;
	return { text, markup: keyboard(rowsOut) };
}

/** Listar's entry point: the filter picker for a domain with listFilterFieldId, page 1 otherwise. */
async function buildListarEntry(env: Env, domain: DomainConfig): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
	if (filterFieldIndex(domain) === -1) return buildListarPage(env, domain, 1);
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows } = await fetchRows(accessToken, env.SHEET_ID, domain);
	// Nothing to pick from in an empty tab -- go straight to "No hay registros".
	if (rows.length === 0) return buildListarPage(env, domain, 1);
	return buildListarPicker(domain, rows);
}

async function buildListarPage(
	env: Env,
	domain: DomainConfig,
	page: number,
	filterToken?: string,
): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { rows: allRows } = await fetchRows(accessToken, env.SHEET_ID, domain);

	const fieldIndex = filterFieldIndex(domain);
	let rows = allRows;
	let filterLabel: string | undefined;
	if (filterToken !== undefined && fieldIndex !== -1) {
		if (filterToken === FILTER_BLANK_TOKEN) {
			filterLabel = LISTAR_BLANK_LABEL;
			rows = allRows.filter((row) => !(row[fieldIndex] ?? '').trim());
		} else {
			filterLabel = filterValues(allRows, fieldIndex)[Number(filterToken)];
			if (filterLabel === undefined) return buildListarPicker(domain, allRows, 'Esa dirección ya no está en la lista.');
			rows = allRows.filter((row) => (row[fieldIndex] ?? '').trim() === filterLabel);
		}
	}
	const tokenPart = filterLabel !== undefined && filterToken !== undefined ? [filterToken] : [];

	const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
	const currentPage = Math.min(Math.max(page, 1), totalPages);
	const start = (currentPage - 1) * PAGE_SIZE;
	const pageRows = rows.slice(start, start + PAGE_SIZE);

	const title = filterLabel !== undefined ? `${domain.label} — ${filterLabel}` : domain.label;
	const text =
		pageRows.length > 0 ? `${title} — página ${currentPage} de ${totalPages}` : `No hay registros de ${domain.label.toLowerCase()}.`;

	const rowButtons = pageRows.map((row) => [button(domain.listLabel(row), encodeCb(['c', domain.letter, keyOf(domain, row)]))]);

	// No page-indicator button here: "página X de Y" already lives in the
	// message text above, so the nav row is icon-only and never gets crowded
	// even with all 4 buttons showing. The filter token (if any) rides along
	// on every nav callback so paging never drops the chosen filter.
	const pageCb = (target: number) => encodeCb(['l', domain.letter, String(target), ...tokenPart]);
	const navRow = [];
	// ⏮/⏭ only add value once ◀/▶ alone would take more than one tap to reach
	// the first/last page — otherwise they'd just duplicate ◀/▶.
	if (currentPage > 2) navRow.push(button('⏮', pageCb(1)));
	if (currentPage > 1) navRow.push(button('◀', pageCb(currentPage - 1)));
	if (currentPage < totalPages) navRow.push(button('▶', pageCb(currentPage + 1)));
	if (currentPage < totalPages - 1) navRow.push(button('⏭', pageCb(totalPages)));

	// A filtered list gets a way back to the picker, so choosing another
	// dirección doesn't mean starting over from /menu.
	const pickerRow = tokenPart.length > 0 ? [[button('◀ Direcciones', encodeCb(['lp', domain.letter]))]] : [];

	return { text, markup: keyboard([...rowButtons, ...(navRow.length > 0 ? [navRow] : []), ...pickerRow, menuButtonRow()]) };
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

/**
 * Builds and sends the "Informe de tóner" CSV: every impresora's most
 * recent reading, grouped B/N vs Color and sorted by urgency, plus stock
 * counts and a "sin lecturas" section -- see tonerReport.ts for the actual
 * report logic. Fetches each of the 3 source tabs exactly once (impresora
 * rows, every toner reading, every stock unit) regardless of how many
 * printers exist, then does all the grouping/sorting/counting in memory.
 * Sent as a document (not a message) since this can easily be too much
 * text for a normal Telegram bubble once there are many printers.
 */
async function handleTonerInformePrompt(env: Env, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.listar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const [{ rows: impresoraRows }, allReadings, allStockUnits] = await Promise.all([
		fetchRows(accessToken, env.SHEET_ID, DOMAINS.impresora),
		findAllTonerReadings(accessToken, env.SHEET_ID),
		findAllStockUnits(accessToken, env.SHEET_ID),
	]);

	const csv = buildTonerReportCsv(impresoraRows, latestReadingByIp(allReadings), stockByIp(allStockUnits));
	const filename = `informe-toner-${todayInMexicoCity()}.csv`;
	await sendDocument(env.TELEGRAM_BOT_TOKEN, chatId, filename, csv, { caption: 'Informe de tóner' });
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
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}
	if (resolution.kind === 'ambiguous') {
		await sendAmbiguousPrinters(env, chatId, 'tl', input, resolution.matches);
		return;
	}

	const { text, markup } = await buildTonerListarPage(env, resolution.row.row[0], 1);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: markup });
}

async function handleListar(env: Env, chatId: number, domain: DomainConfig) {
	const { text, markup } = await buildListarEntry(env, domain);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: markup });
}

const STOCK_COLOR_LABELS: { id: string; label: string; index: number }[] = [
	{ id: 'negro', label: 'Negro', index: 2 },
	{ id: 'azul', label: 'Azul', index: 3 },
	{ id: 'rosa', label: 'Rosa', index: 4 },
	{ id: 'amarillo', label: 'Amarillo', index: 5 },
];

// One row per printer (IP) now -- only the colors that actually have a
// nonzero count are listed, so a B/N printer's line doesn't show three
// "Azul: 0, Rosa: 0, Amarillo: 0" that never apply to it.
function stockLineLabel(row: string[]): string {
	const [ip, modelo, , , , , ultimaActualizacion] = row;
	const nonZero = STOCK_COLOR_LABELS.filter(({ index }) => Number(row[index]) > 0).map(({ label, index }) => `${label}: ${row[index]}`);
	const colores = nonZero.length > 0 ? nonZero.join(', ') : 'sin stock';
	return `${ip} (${modelo}) — ${colores} — ${ultimaActualizacion}`;
}

// Stock's Listar mirrors buildTonerListarPage's shape -- same 10/page +
// ⏮◀▶⏭ + menuButtonRow() shape, plain text lines since there's no per-row
// detail screen to tap into. One row per printer (IP) now (a snapshot, not a
// ledger), so "most recent" means most recently *changed* -- sort by ULTIMA
// ACTUALIZACION descending rather than assuming append order.
async function buildStockListarPage(env: Env, page: number): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const allRows = await findAllStockUnits(accessToken, env.SHEET_ID);
	const mostRecentFirst = [...allRows].sort((a, b) => (b[6] ?? '').localeCompare(a[6] ?? ''));

	const totalPages = Math.max(1, Math.ceil(mostRecentFirst.length / PAGE_SIZE));
	const currentPage = Math.min(Math.max(page, 1), totalPages);
	const start = (currentPage - 1) * PAGE_SIZE;
	const pageRows = mostRecentFirst.slice(start, start + PAGE_SIZE);

	const header =
		pageRows.length > 0 ? `${STOCK_LABEL} — página ${currentPage} de ${totalPages}` : 'No hay unidades en Stock de Consumibles.';
	const text = [header, ...pageRows.map(stockLineLabel)].join('\n');

	const navRow = [];
	if (currentPage > 2) navRow.push(button('⏮', encodeCb(['kp', '1'])));
	if (currentPage > 1) navRow.push(button('◀', encodeCb(['kp', String(currentPage - 1)])));
	if (currentPage < totalPages) navRow.push(button('▶', encodeCb(['kp', String(currentPage + 1)])));
	if (currentPage < totalPages - 1) navRow.push(button('⏭', encodeCb(['kp', String(totalPages)])));

	return { text, markup: keyboard([...(navRow.length > 0 ? [navRow] : []), menuButtonRow()]) };
}

async function handleStockListar(env: Env, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.listar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}
	const { text, markup } = await buildStockListarPage(env, 1);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: markup });
}

/** Same button set as stockFollowUpKeyboard's colors, filtered to just Negro
 * for a B/N printer -- there's only one cartridge to pick from, but it still
 * goes through a tap (rather than skipping straight to the write) so the
 * flow stays cancelable and consistent for both printer types. */
function stockAgregarColorKeyboard(ip: string, tonerTipo: 'B/N' | 'COLOR', tapKind: 'ks' | 'su' | 'kx' = 'ks'): InlineKeyboardMarkup {
	const colors = tonerTipo === 'COLOR' ? TONER_COLOR_LABELS : TONER_COLOR_LABELS.filter((c) => c.id === 'negro');
	const rows = colors.map(({ id, label }) => [button(label, encodeCb([tapKind, id, ip]))]);
	// An explicit ❌ Cancelar (not just ◀ Menú) -- this project's standing
	// convention is every create/edit flow gets a visible Cancelar button.
	// No FlowState survives to this screen (see handleStockAgregarReply), but
	// 'x' tolerates that fine (handleCancelFlow / cancelMessageFor(undefined)).
	return keyboard([...rows, [button('❌ Cancelar', encodeCb(['x']))], menuButtonRow()]);
}

async function handleStockAgregarPrompt(
	env: Env,
	userId: string,
	chatId: number,
	role: Role,
	stockAccion?: 'instalar' | 'ajustar',
): Promise<void> {
	if (!hasRole(role, stockAccionRole(stockAccion))) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, TONER_CREAR_IP_PROMPT, { reply_markup: { force_reply: true } });
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'stock',
		domain: 'impresora',
		key: '',
		chatId,
		promptMessageId,
		...(stockAccion ? { stockAccion } : {}),
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

/** The only reply step of the stock flow: resolves the typed identifier to
 * one printer (same resolveIdentifier tiers as everywhere else -- exact
 * key/ip/#control, then IP last-octet), then hands off to cartridge-color
 * buttons. No FlowState survives past this point -- the color tap
 * (handleStockAgregarColorTap) carries the ip in its own callback_data and
 * writes directly, same as the low-stock follow-up's Pedir/Usar buttons. */
async function handleStockAgregarReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const input = text.trim();
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, DOMAINS.impresora, input);

	if (resolution.kind === 'not-found') {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}
	if (resolution.kind === 'ambiguous') {
		// Keep the flow: tapping one of the printers continues it (kind 'ap').
		await sendAmbiguousPrinters(env, chatId, 'k', input, resolution.matches);
		return;
	}

	const found = resolution.row;
	const ip = found.row[0];
	const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
	const tonerTipo: 'B/N' | 'COLOR' = (found.row[tipoIndex] ?? '').trim().toUpperCase() === 'COLOR' ? 'COLOR' : 'B/N';

	await clearFlow(env.FLOW_KV, userId);
	if (flow.stockAccion === 'ajustar') {
		// The kx tap starts a fresh flow of its own (handleStockAjusteColorTap).
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué tóner ajustas en ${ip}?`, {
			reply_markup: stockAgregarColorKeyboard(ip, tonerTipo, 'kx'),
		});
		return;
	}
	if (flow.stockAccion === 'instalar') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué tóner instalaste en ${ip}?`, {
			reply_markup: stockAgregarColorKeyboard(ip, tonerTipo, 'su'),
		});
		return;
	}
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué cartucho agregas para ${ip}?`, {
		reply_markup: stockAgregarColorKeyboard(ip, tonerTipo),
	});
}

// --- Ajustar stock (S4): inventory-error correction, a signed delta plus a
// required motivo, confirmed via 'y' and logged as "Ajuste de inventario" --
// deliberately distinct from Instalar tóner's "Consumida 1 unidad" audit.

const STOCK_AJUSTE_FORMATO_INVALIDO =
	'Formato inválido. Escribe un número distinto de 0 (con + o -) y el motivo, por ejemplo: -1 conteo físico';
const STOCK_AJUSTE_PATTERN = /^([+-]?\d+)\s+(.+)$/;

function tonerColorLabel(colorId: string): string {
	return TONER_COLOR_LABELS.find((c) => c.id === colorId)?.label ?? colorId;
}

function signedDelta(delta: number): string {
	return delta > 0 ? `+${delta}` : String(delta);
}

/** "delta motivo" -> parsed pair, or null for any shape violation (no motivo,
 * a zero/non-integer delta). */
function parseStockAjuste(text: string): { delta: number; motivo: string } | null {
	const match = text.trim().match(STOCK_AJUSTE_PATTERN);
	if (!match) return null;
	const delta = Number(match[1]);
	const motivo = match[2].trim();
	if (!Number.isSafeInteger(delta) || delta === 0 || !motivo) return null;
	return { delta, motivo };
}

/** Sends the "delta motivo" force_reply prompt and (re)stores the ajuste flow
 * pointing at it -- shared by the kx tap and every re-prompt after a rejected reply. */
async function sendStockAjustePrompt(env: Env, userId: string, chatId: number, ip: string, colorId: string, current: number): Promise<void> {
	const text = `Ajuste de ${tonerColorLabel(colorId)} para ${ip} (stock actual: ${current}). Escribe cuánto sumar o restar y el motivo, por ejemplo: -1 conteo físico`;
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: { force_reply: true } });
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	await putFlow(env.FLOW_KV, userId, {
		v: 1,
		kind: 'stock',
		domain: 'impresora',
		key: ip,
		chatId,
		promptMessageId,
		stockAccion: 'ajustar',
		stockAjusteColor: colorId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	});
}

/** 'kx' tap: the printer and color are known (both in callback_data); ask for the delta + motivo. */
async function handleStockAjusteColorTap(env: Env, callbackQuery: any, colorId: string, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { total } = await countAvailable(accessToken, env.SHEET_ID, ip, colorId);
	await sendStockAjustePrompt(env, userId, chatId, ip, colorId, total);
}

/** The "delta motivo" reply: validates shape and the non-negative result
 * (re-prompting, flow kept, on either failure), then shows the confirm screen. */
async function handleStockAjusteReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const ip = flow.key;
	const colorId = flow.stockAjusteColor!;
	const label = tonerColorLabel(colorId);
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const { total: before } = await countAvailable(accessToken, env.SHEET_ID, ip, colorId);

	const parsed = parseStockAjuste(text);
	if (!parsed) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, STOCK_AJUSTE_FORMATO_INVALIDO);
		await sendStockAjustePrompt(env, userId, chatId, ip, colorId, before);
		return;
	}

	const after = before + parsed.delta;
	if (after < 0) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No puedes dejar el stock en negativo: hay ${before} de ${label}.`);
		await sendStockAjustePrompt(env, userId, chatId, ip, colorId, before);
		return;
	}

	await putFlow(env.FLOW_KV, userId, {
		...flow,
		value: text.trim(),
		stockAjusteDelta: parsed.delta,
		stockAjusteMotivo: parsed.motivo,
	});
	await sendMessage(
		env.TELEGRAM_BOT_TOKEN,
		chatId,
		`Ajustar ${label} de ${ip}: ${before} → ${after} (${signedDelta(parsed.delta)}). Motivo: ${parsed.motivo}. ¿Confirmas?`,
		{ reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('❌ Cancelar', encodeCb(['x']))]]) },
	);
}

/** 'y' on the ajuste summary: adjustStock re-reads the row and applies the
 * delta (refusing a negative result if stock changed meanwhile), and only a
 * real write is audited. MODELO is re-resolved fresh (D5). */
async function handleConfirmStockAjuste(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	const ip = flow.key;
	const colorId = flow.stockAjusteColor!;
	const delta = flow.stockAjusteDelta!;
	const motivo = flow.stockAjusteMotivo ?? '';
	const label = tonerColorLabel(colorId);

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
	const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';

	// Clear the flow BEFORE the write: the delta is relative, so a double tap
	// on Confirmar must not find the flow still pending and apply it twice.
	await clearFlow(env.FLOW_KV, userId);
	const result = await adjustStock(accessToken, env.SHEET_ID, { ip, modelo, color: colorId, delta, fecha: todayInMexicoCity() });
	if (!result) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No pude ajustar ${label} de ${ip}: el stock quedaría en negativo. No cambié nada.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return undefined;
	}

	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'editar',
		domain: 'stock',
		key: ip,
		detail: `Ajuste de inventario ${modelo} ${colorId}: ${result.before} → ${result.after} (${signedDelta(delta)}). Motivo: ${motivo}`,
	});
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Ajusté ${label} de ${ip}: ${result.before} → ${result.after}.`, {
		reply_markup: keyboard([menuButtonRow()]),
	});
	return undefined;
}

// Reportes' Crear flow (kind 'reporteCrear'): same "resolve printer via
// force_reply, then a direct button tap" shape as handleStockAgregarPrompt/
// handleStockAgregarReply above, just with 3 report-motivo buttons instead of 4
// cartridge-color ones -- see reportesCrearMotivoKeyboard.
async function handleReportesCrearPrompt(env: Env, userId: string, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.crear)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, TONER_CREAR_IP_PROMPT, { reply_markup: { force_reply: true } });
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'reporteCrear',
		domain: 'impresora',
		key: '',
		reporteCrearStage: 'ip',
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

// Every motivo button carries the resolved ip itself (kind 'rct'/'rcl'/'rcc'),
// same "the tap carries what it needs" reasoning as stockAgregarColorKeyboard's
// 'ks'. 'rct' also carries the printer's TIPO ('c' = COLOR, 'b' = B/N) so the
// next screen knows which cartridge colors to offer without re-reading the sheet.
function reportesCrearMotivoKeyboard(ip: string, tonerTipo: 'B/N' | 'COLOR'): InlineKeyboardMarkup {
	// Explicit ❌ Cancelar alongside ◀ Menú, same reasoning as
	// stockAgregarColorKeyboard's identical addition.
	return keyboard([
		[button('Tinta / Tóner', encodeCb(['rct', ip, tonerTipo === 'COLOR' ? 'c' : 'b']))],
		[button('Limpieza G. y Mantenimiento', encodeCb(['rcl', ip]))],
		[button('Correctivo', encodeCb(['rcc', ip]))],
		[button('❌ Cancelar', encodeCb(['x']))],
		menuButtonRow(),
	]);
}

/** The only reply step at 'ip' -- resolves the typed identifier to one printer
 * (same resolveIdentifier tiers as everywhere else), then hands off to the 2
 * motivo buttons. No FlowState survives past this point until a motivo tap
 * starts its own 'detalle' (Correctivo only) or 'numero' step. */
async function handleReportesCrearIpReply(
	env: Env,
	userId: string,
	chatId: number,
	flow: FlowState,
	text: string,
	role: Role,
): Promise<void> {
	// Defense in depth, same reasoning as the other reply-step re-checks in this file.
	if (!hasRole(role, ACTION_ROLE.crear)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const input = text.trim();
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, DOMAINS.impresora, input);

	if (resolution.kind === 'not-found') {
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}
	if (resolution.kind === 'ambiguous') {
		// Keep the flow: tapping one of the printers continues it (kind 'ap').
		await sendAmbiguousPrinters(env, chatId, 'rn', input, resolution.matches);
		return;
	}

	const ip = resolution.row.row[0];
	const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
	const tonerTipo: 'B/N' | 'COLOR' = (resolution.row.row[tipoIndex] ?? '').trim().toUpperCase() === 'COLOR' ? 'COLOR' : 'B/N';
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué tipo de reporte quieres crear para ${ip}?`, {
		reply_markup: reportesCrearMotivoKeyboard(ip, tonerTipo),
	});
}

// Tapping "Tinta / Tóner" shows cartridge-color buttons (B/N printers only get
// Negro), each carrying color+ip in its own callback_data (kind 'rck'). No
// FlowState yet: the color tap starts the optional # de reporte step, and the
// report then follows the usual tinta lifecycle through "Actualizar reporte"
// (levantamiento captures the proveedor folio, entrega adds the unit to Stock).
async function handleReportesCrearTintaTap(env: Env, callbackQuery: any, ip: string, tipoFlag: string): Promise<void> {
	const chatId = callbackQuery.message.chat.id;
	const colors = tipoFlag === 'c' ? TONER_COLOR_LABELS : TONER_COLOR_LABELS.filter((c) => c.id === 'negro');
	const rows = colors.map(({ id, label }) => [button(label, encodeCb(['rck', id, ip]))]);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Para qué cartucho es el reporte de tinta de ${ip}?`, {
		reply_markup: keyboard([...rows, [button('❌ Cancelar', encodeCb(['x']))], menuButtonRow()]),
	});
}

// The color tap no longer creates the report on the spot: it asks the optional
// # de reporte first (typed, or Omitir). Either answer then creates the report
// immediately -- still no Confirmar step, same reasoning as handleStockPedirTap:
// opening a tinta report is non-destructive and correctable later.
async function handleReportesCrearTintaColorTap(env: Env, callbackQuery: any, colorId: string, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	await beginReportesCrearNumero(env, userId, chatId, ip, 'tinta', undefined, colorId);
}

/** Creates the tinta report captured by a reporteCrear flow (motivo 'tinta') --
 * from a typed # de reporte or the Omitir tap. ESTADO is always
 * 'pendiente de pedido' (createTintaReport), with or without a number. */
async function createReportesCrearTinta(
	env: Env,
	userId: string,
	chatId: number,
	flow: FlowState,
	userLabel: string,
	numeroReporte?: string,
): Promise<void> {
	const ip = flow.key;
	const colorId = flow.reporteCrearColor!;
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
	const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';

	await createTintaReport(accessToken, env.SHEET_ID, {
		ip,
		modelo,
		color: colorId,
		descripcion: `Tóner ${colorId}, reporte creado manualmente`,
		...(numeroReporte ? { numeroReporte } : {}),
	});
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'crear',
		domain: 'reportes',
		key: ip,
		detail: numeroReporte ? `Reporte de tinta creado (${colorId}, # ${numeroReporte})` : `Reporte de tinta creado (${colorId})`,
	});
	await clearFlow(env.FLOW_KV, userId);

	const text = numeroReporte
		? `Creé un reporte de tinta para ${ip} (${colorId}). Quedó pendiente de pedido.\n# de reporte: ${numeroReporte}\nUsa "Actualizar reporte" para registrar el levantamiento y la entrega.`
		: `Creé un reporte de tinta para ${ip} (${colorId}). Quedó pendiente de pedido.\nUsa "Actualizar reporte" para registrar el # de reporte del proveedor y la entrega.`;
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, text, { reply_markup: keyboard([menuButtonRow()]) });
}

/** Starts the optional 'numero' step for the tapped motivo -- shared by
 * "Limpieza G. y Mantenimiento" (rcl), "Correctivo" (rcc, after its own
 * 'detalle' step below) and Tinta's color tap (rck), since the # de reporte is
 * always the last thing asked. The Omitir button goes first so the force_reply
 * box stays open on the prompt that follows it. */
async function beginReportesCrearNumero(
	env: Env,
	userId: string,
	chatId: number,
	ip: string,
	motivo: 'tinta' | 'limpieza' | 'correctivo',
	detalle?: string,
	color?: string,
): Promise<void> {
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_NUMERO_OMITIR_TEXT, {
		reply_markup: keyboard([[button('Omitir', encodeCb(['rco']))]]),
	});
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_NUMERO_PROMPT, { reply_markup: { force_reply: true } });
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'reporteCrear',
		domain: 'impresora',
		key: ip,
		reporteCrearStage: 'numero',
		reporteCrearMotivo: motivo,
		reporteCrearDetalle: detalle,
		reporteCrearColor: color,
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

// Tapping "Limpieza G. y Mantenimiento" has no further detail to type -- goes
// straight to the 'numero' step (the # de reporte, asked last for both motivos).
async function handleReportesCrearLimpiezaTap(env: Env, callbackQuery: any, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	await beginReportesCrearNumero(env, userId, chatId, ip, 'limpieza');
}

// Tapping "Correctivo" starts the 'detalle' step: one more force_reply (free
// text, since the detail varies too much for a button catalog), then falls
// through to 'numero' too (see handleReportesCrearDetalleReply below).
async function handleReportesCrearCorrectivoTap(env: Env, callbackQuery: any, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;

	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_CORRECTIVO_DETALLE_PROMPT, {
		reply_markup: { force_reply: true },
	});
	const promptMessageId = await extractSentMessageId(promptResponse);

	const now = Date.now();
	const flow: FlowState = {
		v: 1,
		kind: 'reporteCrear',
		domain: 'impresora',
		key: ip,
		reporteCrearStage: 'detalle',
		reporteCrearMotivo: 'correctivo',
		chatId,
		promptMessageId,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};
	await putFlow(env.FLOW_KV, userId, flow);
}

async function handleReportesCrearDetalleReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const detalle = text.trim();
	if (!detalle) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Escribe brevemente qué se va a revisar/reparar.');
		return;
	}
	await beginReportesCrearNumero(env, userId, chatId, flow.key, 'correctivo', detalle);
}

/** Shared by the typed-number reply and the Omitir tap (limpieza/correctivo):
 * stores the decided number ('' = omitted) and shows the Confirmar/Cancelar
 * summary. Storing '' (not undefined) marks the step as answered, so the
 * shared confirm handler accepts it and plain text no longer feeds this step. */
async function showReportesCrearSummary(env: Env, userId: string, chatId: number, flow: FlowState, numeroReporte: string): Promise<void> {
	await putFlow(env.FLOW_KV, userId, { ...flow, value: numeroReporte });

	const numeroLine = `# de reporte: ${numeroReporte || REPORTE_SIN_NUMERO}`;
	const lines =
		flow.reporteCrearMotivo === 'correctivo'
			? [`¿Crear reporte correctivo para ${flow.key}?`, `Detalle: ${flow.reporteCrearDetalle}`, numeroLine]
			: [`¿Crear reporte de limpieza para ${flow.key}?`, numeroLine];

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join('\n'), {
		reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
	});
}

/** The last reply step for every motivo -- the # de reporte, typed by hand
 * (there's no external system generating it). Any non-empty text is
 * accepted, same tolerance as tinta's levantamiento # de reporte proveedor;
 * empty text is still rejected -- skipping is the Omitir button's job. */
async function handleReportesCrearNumeroReply(
	env: Env,
	userId: string,
	chatId: number,
	flow: FlowState,
	text: string,
	userLabel: string,
): Promise<void> {
	const numeroReporte = text.trim();
	if (!numeroReporte) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Escribe el # de reporte.');
		return;
	}

	if (flow.reporteCrearMotivo === 'tinta') {
		await createReportesCrearTinta(env, userId, chatId, flow, userLabel, numeroReporte);
		return;
	}
	await showReportesCrearSummary(env, userId, chatId, flow, numeroReporte);
}

/** "Omitir" (kind 'rco'): only valid while a reporteCrear flow waits at stage
 * 'numero' with no number decided yet. Tinta creates right away without a
 * number; limpieza/correctivo continue to the same summary with a blank one. */
async function handleReportesCrearOmitirTap(env: Env, callbackQuery: any): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'reporteCrear' || flow.reporteCrearStage !== 'numero' || flow.value !== undefined) {
		return { text: EDIT_EXPIRED, show_alert: true };
	}
	if (flow.reporteCrearMotivo === 'tinta') {
		await createReportesCrearTinta(env, userId, chatId, flow, userLabelFor(callbackQuery.from));
		return undefined;
	}
	await showReportesCrearSummary(env, userId, chatId, flow, '');
	return undefined;
}

async function handleConfirmReportesCrear(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	const ip = flow.key;
	const numeroReporte = flow.value!;
	const numeroDisplay = numeroReporte || REPORTE_SIN_NUMERO;
	const numeroAudit = numeroReporte ? `# ${numeroReporte}` : 'sin # de reporte';
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);

	if (flow.reporteCrearMotivo === 'correctivo') {
		const detalle = flow.reporteCrearDetalle!;
		await createCorrectivoReport(accessToken, env.SHEET_ID, { ip, detalle, numeroReporte });
		await logAction(accessToken, env.SHEET_ID, {
			userId,
			userLabel,
			action: 'crear',
			domain: 'reportes',
			key: ip,
			detail: `Reporte correctivo creado: ${detalle} (${numeroAudit})`,
		});
		await clearFlow(env.FLOW_KV, userId);
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`Creé un reporte correctivo para ${ip}. Quedó pendiente.\nDetalle: ${detalle}\n# de reporte: ${numeroDisplay}`,
			{ reply_markup: keyboard([menuButtonRow()]) },
		);
		return undefined;
	}
	if (flow.reporteCrearMotivo !== 'limpieza') {
		// Tinta creates from its numero step directly and never reaches Confirmar.
		return { text: EDIT_EXPIRED, show_alert: true };
	}

	await createLimpiezaReport(accessToken, env.SHEET_ID, { ip, numeroReporte });
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'crear',
		domain: 'reportes',
		key: ip,
		detail: `Reporte de limpieza creado (${numeroAudit})`,
	});
	await clearFlow(env.FLOW_KV, userId);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Creé un reporte de limpieza para ${ip}. Quedó pendiente.\n# de reporte: ${numeroDisplay}`, {
		reply_markup: keyboard([menuButtonRow()]),
	});
	return undefined;
}

// COLOR is a tinta-only concept -- blank for limpieza/correctivo, so this
// falls back to DESCRIPCION (e.g. "Limpieza G. y Mantenimiento", or the
// correctivo detalle) rather than rendering a bare " — " with nothing between the dashes.
// The # REPORTE PROVEEDOR (column H) leads the line when it's known, since it's
// what gets quoted to the provider; a tinta report has none until its
// levantamiento, so a blank one is dropped entirely (no bare "#" or empty
// " — " segment). A "#" typed by hand into the cell is stripped so it isn't doubled.
function reporteLineLabel(row: string[]): string {
	const [fecha, ip, , color, descripcion, estado, , numeroReporte] = row;
	const numero = (numeroReporte ?? '').trim().replace(/^#\s*/, '');
	const base = `${fecha} — ${ip} — ${color || descripcion} — ${estado}`;
	return numero ? `#${numero} — ${base}` : base;
}

// Listar reportes' estado filter, picked before anything is listed and
// carried in the 'rp' callback's 3rd slot so paging keeps it. Matches the
// exact ESTADO text (trimmed, case-insensitive, since the sheet is also
// edited by hand) against both lifecycles' vocabularies:
// 'p' Pendientes = "pendiente" / "pendiente de pedido" (not started),
// 'i' En proceso = "en proceso" / "esperando entrega" (in progress),
// 'c' Cerrados = "cerrado" / "entregado" (terminal for either lifecycle),
// 't' = everything (including any hand-typed estado outside these sets).
// The retired 'e' (Entregados) filter id maps to Cerrados so buttons on old
// messages keep working.
type ReportesFiltro = 'p' | 'i' | 'c' | 't';

const estadoIn =
	(...estados: string[]) =>
	(row: string[]): boolean =>
		estados.includes(normalizedEstado(row));

function normalizedEstado(row: string[]): string {
	return (row[5] ?? '').trim().toLowerCase();
}

const REPORTES_FILTROS: { id: ReportesFiltro; label: string; empty: string; header: string; matches: (row: string[]) => boolean }[] = [
	{
		id: 'p',
		label: 'Pendientes',
		empty: 'No hay reportes pendientes.',
		header: `${REPORTES_LABEL} pendientes`,
		matches: estadoIn('pendiente', 'pendiente de pedido'),
	},
	{
		id: 'i',
		label: 'En proceso',
		empty: 'No hay reportes en proceso.',
		header: `${REPORTES_LABEL} en proceso`,
		matches: estadoIn('en proceso', 'esperando entrega'),
	},
	{
		id: 'c',
		label: 'Cerrados',
		empty: 'No hay reportes cerrados.',
		header: `${REPORTES_LABEL} cerrados`,
		matches: estadoIn('cerrado', 'entregado'),
	},
	{ id: 't', label: 'Todos', empty: 'No hay reportes registrados.', header: REPORTES_LABEL, matches: () => true },
];

const REPORTES_FILTRO_PROMPT = '¿Qué reportes quieres ver?';

function parseReportesFiltro(raw: string | undefined): ReportesFiltro {
	if (raw === 'e') return 'c';
	return REPORTES_FILTROS.find((f) => f.id === raw)?.id ?? 't';
}

// One row of filter buttons; `active` (if any) is marked so the listing shows which one is applied.
function reportesFiltroRows(active?: ReportesFiltro): InlineKeyboardButton[][] {
	return [REPORTES_FILTROS.map((f) => button(f.id === active ? `• ${f.label}` : f.label, encodeCb(['rp', '1', f.id])))];
}

// Reportes' Listar mirrors buildStockListarPage's shape -- a global listing
// (any TIPO: tinta, limpieza, or correctivo), most-recent-first, 10/page.
async function buildReportesListarPage(
	env: Env,
	page: number,
	filtro: ReportesFiltro = 't',
): Promise<{ text: string; markup: InlineKeyboardMarkup }> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const chronological = await findAllReports(accessToken, env.SHEET_ID);
	const filtroInfo = REPORTES_FILTROS.find((f) => f.id === filtro)!;
	// Each row keeps its real sheet row number (header is row 1, so data starts
	// at row 2 -- same numbering as reportes.ts's fetchReporteRows) so its card
	// button can re-read exactly that row.
	const mostRecentFirst = chronological
		.map((row, index) => ({ rowNumber: index + 2, row }))
		.filter(({ row }) => filtroInfo.matches(row))
		.reverse();

	const totalPages = Math.max(1, Math.ceil(mostRecentFirst.length / PAGE_SIZE));
	const currentPage = Math.min(Math.max(page, 1), totalPages);
	const start = (currentPage - 1) * PAGE_SIZE;
	const pageRows = mostRecentFirst.slice(start, start + PAGE_SIZE);

	const header = pageRows.length > 0 ? `${filtroInfo.header} — página ${currentPage} de ${totalPages}` : filtroInfo.empty;
	const text = [header, ...pageRows.map(({ row }) => reporteLineLabel(row))].join('\n');
	// One button per listed report (same line as the text), opening its card;
	// the page+filter ride along so the card's "Volver" returns right here.
	const reportButtons = pageRows.map(({ rowNumber, row }) => [
		button(truncateButtonLabel(reporteLineLabel(row)), encodeCb(['rv', String(rowNumber), String(currentPage), filtro])),
	]);

	const pageCb = (n: number) => encodeCb(['rp', String(n), filtro]);
	const navRow = [];
	if (currentPage > 2) navRow.push(button('⏮', pageCb(1)));
	if (currentPage > 1) navRow.push(button('◀', pageCb(currentPage - 1)));
	if (currentPage < totalPages) navRow.push(button('▶', pageCb(currentPage + 1)));
	if (currentPage < totalPages - 1) navRow.push(button('⏭', pageCb(totalPages)));

	return {
		text,
		markup: keyboard([...reportButtons, ...(navRow.length > 0 ? [navRow] : []), ...reportesFiltroRows(filtro), menuButtonRow()]),
	};
}

const REPORTE_BUTTON_LABEL_MAX = 60;

/** Keeps a listed report's button readable on a phone: long lines (a long
 * correctivo detalle, say) are cut with an ellipsis -- the listing text above
 * still shows the whole line. */
function truncateButtonLabel(label: string): string {
	return label.length <= REPORTE_BUTTON_LABEL_MAX ? label : `${label.slice(0, REPORTE_BUTTON_LABEL_MAX - 1)}…`;
}

const REPORTE_CONCLUIDO_CARD = 'Reporte concluido: no se puede editar.';
const REPORTE_CONCLUIDO_REFUSAL = 'Ese reporte ya está concluido. No cambié nada.';
const REPORTE_NOT_FOUND = 'No encontré ese reporte.';

function isTintaRow(row: string[]): boolean {
	return (row[2] ?? '').trim().toLowerCase() === 'tinta';
}

/** The card (ficha) for one report, opened from Listar (kind 'rv'). Edit
 * buttons follow S5: concluded -> none (and the card says so); open with a #
 * de reporte -> only Editar; open without one -> Agregar # + Editar. They are
 * only shown to the editar role; every edit callback re-checks role and
 * re-reads the row anyway. FECHA LEVANTAMIENTO / FECHA ENTREGA mean fecha de
 * inicio / cierre for limpieza/correctivo (see reportes.ts's COL comment). */
function buildReporteCard(
	report: FoundReporteRow,
	canEdit: boolean,
	page: string,
	filtro: ReportesFiltro,
): { text: string; markup: InlineKeyboardMarkup } {
	const [fecha, ip, tipo, color, descripcion, estado, fechaG, numeroReporte, fechaI, notas] = report.row;
	const isTinta = isTintaRow(report.row);
	const numero = (numeroReporte ?? '').trim();
	const closed = isReporteClosed(tipo, estado);

	const lines = ['Ficha del reporte', `Fecha: ${fecha ?? ''}`, `IP: ${ip ?? ''}`, `Tipo: ${tipo ?? ''}`];
	if (isTinta) lines.push(`Color: ${color ?? ''}`);
	lines.push(`Descripción: ${descripcion ?? ''}`, `Estado: ${estado ?? ''}`, `# de reporte: ${numero || REPORTE_SIN_NUMERO}`);
	if ((fechaG ?? '').trim()) lines.push(`${isTinta ? 'Fecha levantamiento' : 'Fecha de inicio'}: ${fechaG}`);
	if ((fechaI ?? '').trim()) lines.push(`${isTinta ? 'Fecha entrega' : 'Fecha de cierre'}: ${fechaI}`);
	if ((notas ?? '').trim()) lines.push(`Notas: ${notas}`);
	if (closed) lines.push(REPORTE_CONCLUIDO_CARD);

	const rows: InlineKeyboardButton[][] = [];
	if (canEdit && !closed) {
		const row = String(report.rowNumber);
		const editRow = [button('Editar reporte', encodeCb(['rve', row]))];
		rows.push(numero ? editRow : [button('Agregar # de reporte', encodeCb(['rva', row])), ...editRow]);
	}
	rows.push([button('◀ Volver a la lista', encodeCb(['rp', page, filtro]))], menuButtonRow());
	return { text: lines.join('\n'), markup: keyboard(rows) };
}

/** Kind 'rv': open a listed report's card in place (editMessageText). */
async function handleReporteCardTap(env: Env, callbackQuery: any, role: Role, rowNumber: number, page: string, filtro: ReportesFiltro): Promise<Alert> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const report = await getReporteRow(accessToken, env.SHEET_ID, rowNumber);
	if (!report) return { text: REPORTE_NOT_FOUND, show_alert: true };
	const { text, markup } = buildReporteCard(report, hasRole(role, ACTION_ROLE.editar), page, filtro);
	await editMessageText(env.TELEGRAM_BOT_TOKEN, callbackQuery.message.chat.id, callbackQuery.message.message_id, text, {
		reply_markup: markup,
	});
	return undefined;
}

/** Re-reads the card's report fresh (never trusting the card's snapshot) and
 * refuses -- telling the user, writing nothing -- if it's gone or concluded.
 * Returns the open report, or undefined when the caller must stop. */
async function readOpenReporteForEdit(env: Env, chatId: number, rowNumber: number): Promise<FoundReporteRow | undefined> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const report = await getReporteRow(accessToken, env.SHEET_ID, rowNumber);
	if (!report) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_NOT_FOUND, { reply_markup: keyboard([menuButtonRow()]) });
		return undefined;
	}
	if (isReporteClosed(report.row[2], report.row[5])) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_CONCLUIDO_REFUSAL, { reply_markup: keyboard([menuButtonRow()]) });
		return undefined;
	}
	return report;
}

/** A 'reporte'-kind flow bound to one report row, for the card's edit paths. */
function cardReporteFlow(chatId: number, report: FoundReporteRow, overrides: Partial<FlowState>): FlowState {
	const now = Date.now();
	return {
		v: 1,
		kind: 'reporte',
		domain: 'impresora',
		key: report.row[1] ?? '',
		reporteRowNumber: report.rowNumber,
		reporteColor: report.row[3] ?? '',
		chatId,
		promptMessageId: 0,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
		...overrides,
	};
}

/** Kind 'rva': the card's "Agregar # de reporte" -- any open report (tinta at
 * 'pendiente de pedido' included) whose # is still blank. Reuses the T4
 * 'numero' path (force_reply -> Confirmar -> recordNumeroReporte, which
 * re-checks open + blank H at write time). Never offers a second number. */
async function handleReporteCardAgregarNumeroTap(env: Env, callbackQuery: any, rowNumber: number): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const report = await readOpenReporteForEdit(env, chatId, rowNumber);
	if (!report) return;
	if ((report.row[7] ?? '').trim()) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Ese reporte ya tiene # de reporte.', { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}
	await startReporteAgregarNumero(env, userId, chatId, cardReporteFlow(chatId, report, {}));
}

const REPORTE_CAMPOS: Record<ReporteCampoEditable, { cb: string; label: string; articulo: string }> = {
	color: { cb: 'c', label: 'Color', articulo: 'el color' },
	descripcion: { cb: 'd', label: 'Descripción', articulo: 'la descripción' },
	notas: { cb: 'n', label: 'Notas', articulo: 'las notas' },
};

const REPORTE_TEXT_CAMPOS: Record<'descripcion' | 'notas', { actual: string; prompt: string; empty: string }> = {
	descripcion: { actual: 'Descripción actual', prompt: 'Escribe la nueva descripción:', empty: 'Escribe la nueva descripción.' },
	notas: { actual: 'Notas actuales', prompt: 'Escribe las nuevas notas:', empty: 'Escribe las nuevas notas.' },
};

function parseReporteCampo(raw: string | undefined): ReporteCampoEditable | undefined {
	return (Object.keys(REPORTE_CAMPOS) as ReporteCampoEditable[]).find((campo) => REPORTE_CAMPOS[campo].cb === raw);
}

/** Kind 'rve': the card's "Editar reporte" field picker -- Color only for tinta. */
async function handleReporteCardEditarTap(env: Env, callbackQuery: any, rowNumber: number): Promise<void> {
	const chatId = callbackQuery.message.chat.id;
	const report = await readOpenReporteForEdit(env, chatId, rowNumber);
	if (!report) return;
	const campos: ReporteCampoEditable[] = isTintaRow(report.row) ? ['color', 'descripcion', 'notas'] : ['descripcion', 'notas'];
	const row = String(report.rowNumber);
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Qué quieres editar del reporte de ${report.row[1]}?`, {
		reply_markup: keyboard([campos.map((campo) => button(REPORTE_CAMPOS[campo].label, encodeCb(['rvf', row, REPORTE_CAMPOS[campo].cb]))), menuButtonRow()]),
	});
}

/** Kind 'rvf': a field was picked. Color -> color buttons (kind 'rvc', filtered
 * by the printer's TIPO when it's known to be B/N); Descripción/Notas ->
 * force_reply, then a Confirmar/Cancelar summary (stage 'editar'). */
async function handleReporteCardCampoTap(env: Env, callbackQuery: any, rowNumber: number, campo: ReporteCampoEditable): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const report = await readOpenReporteForEdit(env, chatId, rowNumber);
	if (!report) return undefined;
	const ip = report.row[1] ?? '';

	if (campo === 'color') {
		if (!isTintaRow(report.row)) return { text: 'Ese campo no aplica a este reporte.', show_alert: true };
		const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
		const printer = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
		const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
		const isBn = (printer?.row[tipoIndex] ?? '').trim().toUpperCase() === 'B/N';
		const colors = isBn ? TONER_COLOR_LABELS.filter((c) => c.id === 'negro') : TONER_COLOR_LABELS;
		const rows = colors.map(({ id, label }) => [button(label, encodeCb(['rvc', String(report.rowNumber), id]))]);
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`Color actual: ${report.row[3] || '(vacío)'}. Elige el nuevo color del reporte de ${ip}:`,
			{ reply_markup: keyboard([...rows, menuButtonRow()]) },
		);
		return undefined;
	}

	const textCampo = REPORTE_TEXT_CAMPOS[campo];
	const actual = (campo === 'descripcion' ? report.row[4] : report.row[9]) ?? '';
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `${textCampo.actual}: ${actual || '(vacío)'}\n${textCampo.prompt}`, {
		reply_markup: { force_reply: true },
	});
	await putFlow(
		env.FLOW_KV,
		userId,
		cardReporteFlow(chatId, report, {
			reporteStage: 'editar',
			reporteEditCampo: campo,
			promptMessageId: await extractSentMessageId(promptResponse),
		}),
	);
	return undefined;
}

/** Shared tail of every "Editar reporte" write: updateReporteCampo writes only
 * that column after re-checking the row is still open; then audit + reply. */
async function applyReporteCampoEdit(
	env: Env,
	userId: string,
	userLabel: string,
	chatId: number,
	rowNumber: number,
	ip: string,
	campo: ReporteCampoEditable,
	nuevo: string,
): Promise<void> {
	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const result = await updateReporteCampo(accessToken, env.SHEET_ID, rowNumber, campo, nuevo);
	if (!result) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_CONCLUIDO_REFUSAL, { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}
	const anterior = result.anterior || '(vacío)';
	const { label, articulo } = REPORTE_CAMPOS[campo];
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'editar',
		domain: 'reportes',
		key: ip,
		detail: `${label}: ${anterior} → ${nuevo}`,
	});
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Actualicé ${articulo} del reporte de ${ip}: ${anterior} → ${nuevo}.`, {
		reply_markup: keyboard([menuButtonRow()]),
	});
}

/** Kind 'rvc': a color tap writes COLOR right away (no Confirmar -- the tap
 * itself is the choice, same as Crear's color pick), after a fresh re-read. */
async function handleReporteCardColorTap(env: Env, callbackQuery: any, rowNumber: number, colorId: string): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	if (!TONER_COLOR_LABELS.some((c) => c.id === colorId)) return { text: 'Acción no reconocida.', show_alert: true };
	const report = await readOpenReporteForEdit(env, chatId, rowNumber);
	if (!report) return undefined;
	if (!isTintaRow(report.row)) return { text: 'Ese campo no aplica a este reporte.', show_alert: true };
	if (colorId !== 'negro') {
		// The picker only offers Negro for a B/N printer; enforce it server-side too.
		const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
		const printer = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, report.row[1] ?? '');
		const tipoIndex = DOMAINS.impresora.fields.findIndex((f) => f.id === 'tipo');
		if ((printer?.row[tipoIndex] ?? '').trim().toUpperCase() === 'B/N') {
			return { text: 'Ese color no aplica a una impresora B/N.', show_alert: true };
		}
	}
	if ((report.row[3] ?? '').trim() === colorId) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `El color ya es ${colorId}. No cambié nada.`, { reply_markup: keyboard([menuButtonRow()]) });
		return undefined;
	}
	await applyReporteCampoEdit(env, userId, userLabelFor(callbackQuery.from), chatId, report.rowNumber, report.row[1] ?? '', 'color', colorId);
	return undefined;
}

/** Confirmar on a Descripción/Notas edit (flow stage 'editar'). */
async function confirmReporteEditar(env: Env, userId: string, chatId: number, flow: FlowState, userLabel: string): Promise<Alert> {
	await clearFlow(env.FLOW_KV, userId);
	await applyReporteCampoEdit(env, userId, userLabel, chatId, flow.reporteRowNumber!, flow.key, flow.reporteEditCampo!, flow.value!);
	return undefined;
}

async function handleReportesListar(env: Env, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.listar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTES_FILTRO_PROMPT, {
		reply_markup: keyboard([...reportesFiltroRows(), menuButtonRow()]),
	});
}

// Same tappable pick-list shape as ambiguousMatchesKeyboard, adjusted for
// reports (label = COLOR + ESTADO, target = the report's own rowNumber
// rather than a domain row's key) instead of domain rows.
// Same COLOR-blank-for-limpieza/correctivo fallback as reporteLineLabel.
function reportesAmbiguousKeyboard(ip: string, reports: FoundReporteRow[]): InlineKeyboardMarkup {
	const rows = reports.map((r) => [button(`${r.row[3] || r.row[4]} — ${r.row[5]}`, encodeCb(['rr', ip, String(r.rowNumber)]))]);
	return keyboard([...rows, menuButtonRow()]);
}

// Shown for the 3 date-bearing stages (entrega/inicio/cierre) instead of an
// immediate force_reply -- "Usar hoy" is the fast path (feeds today's date
// through the exact same reply handler a manual date would use), "Escribir
// otra fecha" is the escape hatch for the real "the box arrived the next
// day"-style case. `agregarNumero` adds the "Agregar # de reporte" side path
// (kind 'ra') for a report whose # REPORTE PROVEEDOR is still blank.
function reporteFechaKeyboard(agregarNumero = false): InlineKeyboardMarkup {
	return keyboard([
		[button('Usar hoy', encodeCb(['rh']))],
		[button('Escribir otra fecha', encodeCb(['rf']))],
		...(agregarNumero ? [[button('Agregar # de reporte', encodeCb(['ra']))]] : []),
		[button('❌ Cancelar', encodeCb(['x']))],
		menuButtonRow(),
	]);
}

/** The three stages that open on reporteFechaKeyboard -- the only ones its
 * buttons (rh/rf/ra) may act on, so a stale tap can never feed a date into the
 * levantamiento/numero/observaciones steps. */
function isReporteFechaStage(stage: FlowState['reporteStage']): stage is 'entrega' | 'inicio' | 'cierre' {
	return stage === 'entrega' || stage === 'inicio' || stage === 'cierre';
}

async function showLevantamientoSummary(env: Env, userId: string, chatId: number, flow: FlowState, numero: string): Promise<void> {
	await putFlow(env.FLOW_KV, userId, { ...flow, value: numero });
	await sendMessage(
		env.TELEGRAM_BOT_TOKEN,
		chatId,
		`¿Registrar levantamiento del reporte de ${flow.key} (${flow.reporteColor})? # Reporte proveedor: ${numero}`,
		{ reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]) },
	);
}

const REPORTE_FECHA_LABEL: Record<'entrega' | 'inicio' | 'cierre', string> = {
	entrega: 'entrega',
	inicio: 'inicio',
	cierre: 'cierre',
};

/**
 * Starts the update for whichever step the selected report is currently at,
 * and stores a 'reporte'-kind flow carrying its rowNumber/color forward.
 * Branches by the report's TIPO first, since tinta and limpieza/correctivo
 * use different ESTADO vocabularies (TintaEstado vs VisitaEstado) sharing
 * the same ESTADO column: tinta goes pendiente de pedido -> levantamiento,
 * esperando entrega -> entrega; limpieza/correctivo goes pendiente -> inicio,
 * en proceso -> cierre. The report's terminal ESTADO ('entregado'/'cerrado')
 * shouldn't reach here (findOpenReportsByIp already excludes it) but is
 * guarded anyway, same defense-in-depth spirit as the rest of this file.
 *
 * levantamiento is unaffected by the date-defaulting redesign below (it
 * never asked for a date -- see REPORTE_LEVANTAMIENTO_PROMPT's neighboring
 * comment). entrega/inicio/cierre now open on reporteFechaKeyboard's
 * Usar-hoy/Escribir-otra-fecha screen instead of an immediate force_reply.
 */
async function beginReporteUpdate(env: Env, userId: string, chatId: number, ip: string, report: FoundReporteRow): Promise<void> {
	const tipo = report.row[2];
	const estado = report.row[5];
	const color = report.row[3];
	const numeroReporte = (report.row[7] ?? '').trim();
	const isTinta = tipo === 'tinta';

	const openEstados = isTinta ? ['pendiente de pedido', 'esperando entrega'] : ['pendiente', 'en proceso'];
	if (!openEstados.includes(estado)) {
		const colorSuffix = color ? ` (${color})` : '';
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `El reporte de ${ip}${colorSuffix} ya no está abierto.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}

	const reporteStage: NonNullable<FlowState['reporteStage']> = isTinta
		? estado === 'pendiente de pedido'
			? 'levantamiento'
			: 'entrega'
		: estado === 'pendiente'
			? 'inicio'
			: 'cierre';

	const now = Date.now();
	const baseFlow: FlowState = {
		v: 1,
		kind: 'reporte',
		domain: 'impresora',
		key: ip,
		reporteStage,
		reporteRowNumber: report.rowNumber,
		reporteColor: color,
		chatId,
		promptMessageId: 0,
		createdAt: now,
		expiresAt: now + FLOW_TTL_MS,
	};

	if (reporteStage === 'levantamiento') {
		// Number already captured at creation: don't ask it again, go straight to
		// the levantamiento confirm using it.
		if (numeroReporte) {
			await showLevantamientoSummary(env, userId, chatId, baseFlow, numeroReporte);
			return;
		}
		const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_LEVANTAMIENTO_PROMPT, {
			reply_markup: { force_reply: true },
		});
		await putFlow(env.FLOW_KV, userId, { ...baseFlow, promptMessageId: await extractSentMessageId(promptResponse) });
		return;
	}

	// entrega/inicio/cierre: no promptMessageId yet -- nothing is force_reply-ing
	// at this point, only the date-decision buttons below, and no plain text
	// reply reaches handleFlowReply without an active force_reply to quote.
	await putFlow(env.FLOW_KV, userId, baseFlow);
	const today = todayInMexicoCity();
	await sendMessage(
		env.TELEGRAM_BOT_TOKEN,
		chatId,
		`Fecha de ${REPORTE_FECHA_LABEL[reporteStage]} para ${ip}: ${today} (hoy).\n¿La usamos o quieres escribir otra fecha?`,
		{ reply_markup: reporteFechaKeyboard(!numeroReporte) },
	);
}

/** Tapping "Agregar # de reporte" on reporteFechaKeyboard -- moves the flow to
 * the 'numero' side path and asks the number (force_reply). Whether column H
 * is still blank is re-checked at write time by recordNumeroReporte. */
async function handleReporteAgregarNumeroTap(env: Env, callbackQuery: any): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;

	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'reporte' || !isReporteFechaStage(flow.reporteStage) || flow.value !== undefined) {
		return { text: EDIT_EXPIRED, show_alert: true };
	}

	await startReporteAgregarNumero(env, userId, chatId, flow);
	return undefined;
}

/** Asks the # de reporte (force_reply) and stores `flow` at stage 'numero' --
 * shared by Actualizar's 'ra' and the Listar card's 'rva'. */
async function startReporteAgregarNumero(env: Env, userId: string, chatId: number, flow: FlowState): Promise<void> {
	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_AGREGAR_NUMERO_PROMPT, {
		reply_markup: { force_reply: true },
	});
	await putFlow(env.FLOW_KV, userId, {
		...flow,
		reporteStage: 'numero',
		value: undefined,
		promptMessageId: await extractSentMessageId(promptResponse),
	});
}

/** Tapping "Usar hoy" on reporteFechaKeyboard -- feeds today's date through
 * handleReporteValueReply exactly as if the user had typed it, reusing 100%
 * of its validation/summary/next-step logic (today's date always matches
 * REPORTE_ENTREGA_DATE_PATTERN, so this can never fail validation). */
async function handleReporteFechaHoyTap(env: Env, callbackQuery: any): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;

	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'reporte' || !isReporteFechaStage(flow.reporteStage)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, EDIT_EXPIRED, { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}

	await handleReporteValueReply(env, userId, chatId, flow, todayInMexicoCity());
}

/** Tapping "Escribir otra fecha" on reporteFechaKeyboard -- sends the same
 * force_reply prompt this stage used to open with unconditionally. */
async function handleReporteFechaEscribirTap(env: Env, callbackQuery: any): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;

	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'reporte' || !isReporteFechaStage(flow.reporteStage)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, EDIT_EXPIRED, { reply_markup: keyboard([menuButtonRow()]) });
		return;
	}

	const promptText =
		flow.reporteStage === 'entrega'
			? REPORTE_ENTREGA_PROMPT
			: flow.reporteStage === 'inicio'
				? REPORTE_INICIO_PROMPT
				: REPORTE_CIERRE_FECHA_PROMPT;

	const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, promptText, { reply_markup: { force_reply: true } });
	await putFlow(env.FLOW_KV, userId, { ...flow, promptMessageId: await extractSentMessageId(promptResponse) });
}

async function handleReportesActualizarPrompt(env: Env, chatId: number, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.editar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}
	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTES_ACTUALIZAR_PROMPT, { reply_markup: { force_reply: true } });
}

// Stateless, like handleTonerListarReply/handleConsultar's reply handling: no
// FlowState needed until a single report is actually selected -- only then
// does beginReporteUpdate start one.
async function handleReportesActualizarReply(env: Env, userId: string, chatId: number, input: string, role: Role): Promise<void> {
	if (!hasRole(role, ACTION_ROLE.editar)) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
		return;
	}

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const resolution = await resolveIdentifier(accessToken, env.SHEET_ID, DOMAINS.impresora, input);

	if (resolution.kind === 'not-found') {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No encontré ninguna impresora con "${input}".`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}
	if (resolution.kind === 'ambiguous') {
		await sendAmbiguousPrinters(env, chatId, 'ru', input, resolution.matches);
		return;
	}

	const ip = resolution.row.row[0];
	const openReports = await findOpenReportsByIp(accessToken, env.SHEET_ID, ip);

	if (openReports.length === 0) {
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No hay reportes pendientes para ${ip}.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}
	if (openReports.length === 1) {
		await beginReporteUpdate(env, userId, chatId, ip, openReports[0]);
		return;
	}

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Hay ${openReports.length} reportes abiertos para ${ip}, elige uno:`, {
		reply_markup: reportesAmbiguousKeyboard(ip, openReports),
	});
}

async function handleReporteValueReply(env: Env, userId: string, chatId: number, flow: FlowState, text: string): Promise<void> {
	const value = text.trim();

	if (flow.reporteStage === 'editar') {
		const campo = flow.reporteEditCampo!;
		if (!value) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_TEXT_CAMPOS[campo].empty);
			return;
		}
		await putFlow(env.FLOW_KV, userId, { ...flow, value });
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Cambiar ${REPORTE_CAMPOS[campo].articulo} del reporte de ${flow.key} a "${value}"?`, {
			reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
		});
		return;
	}

	if (flow.reporteStage === 'levantamiento') {
		if (!value) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Escribe el # de reporte del proveedor.');
			return;
		}
		await showLevantamientoSummary(env, userId, chatId, flow, value);
		return;
	}

	if (flow.reporteStage === 'numero') {
		if (!value) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Escribe el # de reporte.');
			return;
		}
		await putFlow(env.FLOW_KV, userId, { ...flow, value });
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Agregar el # de reporte ${value} al reporte de ${flow.key}?`, {
			reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
		});
		return;
	}

	if (flow.reporteStage === 'entrega') {
		if (!REPORTE_ENTREGA_DATE_PATTERN.test(value)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Fecha inválida. Escribe la fecha de entrega en formato YYYY-MM-DD.');
			return;
		}
		await putFlow(env.FLOW_KV, userId, { ...flow, value });
		await sendMessage(
			env.TELEGRAM_BOT_TOKEN,
			chatId,
			`¿Registrar entrega del reporte de ${flow.key} (${flow.reporteColor}) con fecha ${value}?`,
			{
				reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
			},
		);
		return;
	}

	if (flow.reporteStage === 'inicio') {
		if (!REPORTE_ENTREGA_DATE_PATTERN.test(value)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Fecha inválida. Escribe la fecha de inicio en formato YYYY-MM-DD.');
			return;
		}
		await putFlow(env.FLOW_KV, userId, { ...flow, value });
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `¿Registrar inicio del reporte de ${flow.key} con fecha ${value}?`, {
			reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]),
		});
		return;
	}

	if (flow.reporteStage === 'cierre') {
		if (!REPORTE_ENTREGA_DATE_PATTERN.test(value)) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Fecha inválida. Escribe la fecha de cierre en formato YYYY-MM-DD.');
			return;
		}
		// Inline buttons and force_reply can't share a message: the button goes
		// first so the reply box stays active on the prompt that follows it.
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_CIERRE_SIN_OBS_TEXT, {
			reply_markup: keyboard([[button('Sin observaciones', encodeCb(['so']))]]),
		});
		const promptResponse = await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, REPORTE_CIERRE_OBSERVACIONES_PROMPT, {
			reply_markup: { force_reply: true },
		});
		await putFlow(env.FLOW_KV, userId, {
			...flow,
			reporteStage: 'cierre-observaciones',
			reporteFechaCierre: value,
			promptMessageId: await extractSentMessageId(promptResponse),
		});
		return;
	}

	// cierre-observaciones: "-" (or blank) opts out, any other text is kept as-is.
	await showCierreSummary(env, userId, chatId, flow, value === '-' ? '' : value);
}

async function showCierreSummary(env: Env, userId: string, chatId: number, flow: FlowState, observaciones: string): Promise<void> {
	await putFlow(env.FLOW_KV, userId, { ...flow, value: observaciones });
	const obsLine = observaciones ? `\nObservaciones: ${observaciones}` : '';
	await sendMessage(
		env.TELEGRAM_BOT_TOKEN,
		chatId,
		`¿Registrar cierre del reporte de ${flow.key} con fecha ${flow.reporteFechaCierre}?${obsLine}`,
		{ reply_markup: keyboard([[button('Confirmar', encodeCb(['y'])), button('Cancelar', encodeCb(['x']))]]) },
	);
}

async function handleCierreSinObservacionesTap(env: Env, callbackQuery: any): Promise<Alert> {
	const userId = String(callbackQuery.from.id);
	const flow = await getFlow(env.FLOW_KV, userId);
	if (!flow || flow.kind !== 'reporte' || flow.reporteStage !== 'cierre-observaciones') {
		return { text: EDIT_EXPIRED, show_alert: true };
	}
	await showCierreSummary(env, userId, callbackQuery.message.chat.id, flow, '');
	return undefined;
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

// "Pedir al proveedor" tapping this button IS the decision -- it only opens
// a tinta report, non-destructive and easy to correct later, so no separate
// Confirmar/Cancelar is needed here (unlike "Ya tengo stock" below, which
// deducts real stock and does show its own confirm step). Re-checks editor+
// here, same defense-in-depth reasoning as every other confirm-adjacent
// callback in this file.
async function handleStockPedirTap(env: Env, callbackQuery: any, colorId: string, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const userLabel = userLabelFor(callbackQuery.from);

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
	const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';

	await createTintaReport(accessToken, env.SHEET_ID, {
		ip,
		modelo,
		color: colorId,
		descripcion: `Tóner ${colorId} bajo, pedido generado desde una lectura de tóner`,
	});
	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'crear',
		domain: 'reportes',
		key: ip,
		detail: `Reporte de tinta creado (${colorId})`,
	});

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Creé un reporte de tinta para ${ip} (${colorId}). Quedó pendiente de pedido.`, {
		reply_markup: keyboard([menuButtonRow()]),
	});
}

// First tap on "Ya tengo stock, no hace falta pedir": shows a Confirmar/
// Cancelar step rather than consuming immediately -- this used to consume on
// the spot with no way to back out, which bit the project owner in practice
// (a tap they weren't ready to commit to silently deducted stock). No
// FlowState needed: colorId+ip travel in the Confirmar button's own
// callback_data (kind 'sc'), same stateless shape as sp/su themselves; ❌
// Cancelar reuses the generic 'x' kind (handleCancelFlow already tolerates
// "no active FlowState" fine, replying a plain "Cancelado.").
async function handleStockUsarTap(env: Env, callbackQuery: any, colorId: string, ip: string): Promise<void> {
	const chatId = callbackQuery.message.chat.id;

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
	const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';

	await sendMessage(
		env.TELEGRAM_BOT_TOKEN,
		chatId,
		`¿Confirmas que instalaste un tóner ${modelo} ${colorId} en ${ip}? Se restará 1 del stock.`,
		{
			reply_markup: keyboard([[button('Confirmar', encodeCb(['sc', colorId, ip])), button('❌ Cancelar', encodeCb(['x']))]]),
		},
	);
}

// Confirmar tap from handleStockUsarTap's screen above: the actual
// consumeStock write happens only here. Re-resolves modelo fresh (D5: never
// trust anything cached across the request boundary that separated the first
// tap from this one) right before the real write.
async function handleStockUsarConfirmTap(env: Env, callbackQuery: any, colorId: string, ip: string): Promise<void> {
	const userId = String(callbackQuery.from.id);
	const chatId = callbackQuery.message.chat.id;
	const userLabel = userLabelFor(callbackQuery.from);

	const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
	const printerFound = await findRowByKey(accessToken, env.SHEET_ID, DOMAINS.impresora, ip);
	const modelo = printerFound?.row[MODELO_FIELD_INDEX] ?? '';

	const consumed = await consumeStock(accessToken, env.SHEET_ID, ip, colorId);
	if (!consumed) {
		// A race since the follow-up message was sent (someone else consumed it
		// first, or it was already at 0) -- tell the user clearly rather than
		// silently "succeeding".
		await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `No había stock disponible de ${modelo} ${colorId} al confirmar. No desconté nada.`, {
			reply_markup: keyboard([menuButtonRow()]),
		});
		return;
	}

	await logAction(accessToken, env.SHEET_ID, {
		userId,
		userLabel,
		action: 'editar',
		domain: 'stock',
		key: ip,
		detail: `Consumida 1 unidad de ${modelo} ${colorId}`,
	});

	await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Registré la instalación: se descontó 1 unidad de ${modelo} ${colorId} para ${ip}.`, {
		reply_markup: keyboard([menuButtonRow()]),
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
		} else if (kind === 'vm' && domain && rest[0]) {
			await handleVerMas(env, chatId, domain, rest[0]);
		} else if (kind === 'b' && domain && rest[0]) {
			if (!hasRole(role, 'admin')) {
				alert = insufficientRoleAlert();
			} else {
				await handleBorrarPrompt(env, callbackQuery, domain, rest[0]);
			}
		} else if (kind === 'l' && domain) {
			const page = Number(rest[0]) || 1;
			const { text, markup } = await buildListarPage(env, domain, page, rest[1]);
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'lp' && domain) {
			const { text, markup } = await buildListarEntry(env, domain);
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
		} else if (kind === 'd' && letter === REPORTES_LETTER) {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué quieres hacer con ${REPORTES_LABEL.toLowerCase()}?`, {
				reply_markup: reportesActionMenuKeyboard(role),
			});
		} else if (kind === 'd' && letter === STOCK_LETTER) {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, `¿Qué quieres hacer con ${STOCK_LABEL.toLowerCase()}?`, {
				reply_markup: stockActionMenuKeyboard(role),
			});
		} else if (kind === 'rl') {
			if (!hasRole(role, ACTION_ROLE.listar)) {
				alert = insufficientRoleAlert();
			} else {
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, REPORTES_FILTRO_PROMPT, {
					reply_markup: keyboard([...reportesFiltroRows(), menuButtonRow()]),
				});
			}
		} else if (kind === 'ru') {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReportesActualizarPrompt(env, chatId, role);
			}
		} else if (kind === 'rp') {
			// 'rp' repurposes the `letter` slot for the page number (no domain
			// letter needed -- Listar reportes is global), same as 'tp' does for ip;
			// rest[0] is the estado filter (absent on pre-filter buttons -> Todos).
			const page = Number(letter) || 1;
			const { text, markup } = await buildReportesListarPage(env, page, parseReportesFiltro(rest[0]));
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'rr' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				// Re-resolve fresh rather than trusting the ambiguous pick list's
				// stale snapshot (defense in depth, D5 spirit) -- also the only way
				// to recover TIPO/ESTADO/COLOR, which the pick list's callback_data
				// doesn't carry (it only carries ip+rowNumber to stay well under
				// encodeCb's 64-byte limit). findOpenReportsByIp (not the
				// tinta-only findOpenTintaReportsByIp) since this pick list can mix
				// any TIPO for the same ip.
				const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
				const openReports = await findOpenReportsByIp(accessToken, env.SHEET_ID, letter);
				const rowNumber = Number(rest[0]);
				const report = openReports.find((r) => r.rowNumber === rowNumber);
				if (!report) {
					alert = { text: 'Ese reporte ya no está abierto.', show_alert: true };
				} else {
					await beginReporteUpdate(env, userId, chatId, letter, report);
				}
			}
		} else if (kind === 'rh') {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReporteFechaHoyTap(env, callbackQuery);
			}
		} else if (kind === 'rf') {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReporteFechaEscribirTap(env, callbackQuery);
			}
		} else if (kind === 'ra') {
			// "Agregar # de reporte": same role as the rest of Actualizar reporte.
			alert = hasRole(role, ACTION_ROLE.editar) ? await handleReporteAgregarNumeroTap(env, callbackQuery) : insufficientRoleAlert();
		} else if (kind === 'rv' && letter) {
			// Listar → tap a report: its card. 'letter' carries the sheet row,
			// rest[0]/rest[1] the listing's page/filter for "Volver a la lista".
			alert = hasRole(role, ACTION_ROLE.listar)
				? await handleReporteCardTap(env, callbackQuery, role, Number(letter), rest[0] || '1', parseReportesFiltro(rest[1]))
				: insufficientRoleAlert();
		} else if (kind === 'rva' && letter) {
			// Card edit callbacks: same role as Actualizar reporte, re-checked here
			// (a viewer never sees them, but could forge one).
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReporteCardAgregarNumeroTap(env, callbackQuery, Number(letter));
			}
		} else if (kind === 'rve' && letter) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReporteCardEditarTap(env, callbackQuery, Number(letter));
			}
		} else if (kind === 'rvf' && letter && parseReporteCampo(rest[0])) {
			alert = hasRole(role, ACTION_ROLE.editar)
				? await handleReporteCardCampoTap(env, callbackQuery, Number(letter), parseReporteCampo(rest[0])!)
				: insufficientRoleAlert();
		} else if (kind === 'rvc' && letter && rest[0]) {
			alert = hasRole(role, ACTION_ROLE.editar)
				? await handleReporteCardColorTap(env, callbackQuery, Number(letter), rest[0])
				: insufficientRoleAlert();
		} else if (kind === 'rco') {
			// "Omitir" on Crear reporte's optional # de reporte: same role as the Crear flow.
			alert = hasRole(role, ACTION_ROLE.crear) ? await handleReportesCrearOmitirTap(env, callbackQuery) : insufficientRoleAlert();
		} else if (kind === 'rn') {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReportesCrearPrompt(env, userId, chatId, role);
			}
		} else if (kind === 'rct' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReportesCrearTintaTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'rck' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReportesCrearTintaColorTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'rcl' && letter) {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReportesCrearLimpiezaTap(env, callbackQuery, letter);
			}
		} else if (kind === 'rcc' && letter) {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleReportesCrearCorrectivoTap(env, callbackQuery, letter);
			}
		} else if (kind === 'ea' && letter) {
			// 'ea' repurposes the `letter` slot for the área prefix, same as 'ei' does for the IP.
			alert = hasRole(role, ACTION_ROLE.crear) ? await handleEquipoCrearAreaTap(env, callbackQuery, letter) : insufficientRoleAlert();
		} else if (kind === 'ei' && letter) {
			// 'ei' repurposes the `letter` slot for the picked IP, same as 'rcl' does.
			alert = hasRole(role, ACTION_ROLE.crear) ? await handleEquipoCrearIpTap(env, callbackQuery, letter) : insufficientRoleAlert();
		} else if (kind === 'ep') {
			// Same 'letter'-as-page repurposing as 'rp'/'kp'.
			alert = hasRole(role, ACTION_ROLE.crear)
				? await handleEquipoCrearIpPageTap(env, callbackQuery, Number(letter) || 1)
				: insufficientRoleAlert();
		} else if (kind === 'kl') {
			if (!hasRole(role, ACTION_ROLE.listar)) {
				alert = insufficientRoleAlert();
			} else {
				const { text, markup } = await buildStockListarPage(env, 1);
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
			}
		} else if (kind === 'kg') {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockAgregarPrompt(env, userId, chatId, role);
			}
		} else if (kind === 'ki') {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockAgregarPrompt(env, userId, chatId, role, 'instalar');
			}
		} else if (kind === 'kj') {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockAgregarPrompt(env, userId, chatId, role, 'ajustar');
			}
		} else if (kind === 'kx' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else if (!TONER_COLOR_LABELS.some((c) => c.id === letter)) {
				// Only reachable with hand-crafted callback_data: never let an unknown color reach adjustStock.
				alert = { text: 'Color de tóner inválido.', show_alert: true };
			} else {
				await handleStockAjusteColorTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'ks' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.crear)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockAgregarColorTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'kp') {
			// Same 'letter'-as-page repurposing as 'rp' above.
			const page = Number(letter) || 1;
			const { text, markup } = await buildStockListarPage(env, page);
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'sp' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockPedirTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'su' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockUsarTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'sc' && letter && rest[0]) {
			if (!hasRole(role, ACTION_ROLE.editar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleStockUsarConfirmTap(env, callbackQuery, letter, rest[0]);
			}
		} else if (kind === 'ap' && letter && rest[0]) {
			// 'ap' repurposes the `letter` slot for the AmbiguousPrinterContext.
			alert = await handleAmbiguousPrinterTap(env, callbackQuery, letter, rest[0], role);
		} else if (kind === 'ev' && letter) {
			// 'ev' repurposes the `letter` slot for the picked option's index.
			alert = hasRole(role, ACTION_ROLE.editar) ? await handleEditChoiceTap(env, callbackQuery, Number(letter)) : insufficientRoleAlert();
		} else if (kind === 'ew') {
			alert = hasRole(role, ACTION_ROLE.editar) ? await handleEditWriteOtherTap(env, callbackQuery) : insufficientRoleAlert();
		} else if (kind === 'so') {
			alert = hasRole(role, ACTION_ROLE.editar) ? await handleCierreSinObservacionesTap(env, callbackQuery) : insufficientRoleAlert();
		} else if (kind === 'tb' && (letter === 'bien' || letter === 'bajo')) {
			alert = hasRole(role, ACTION_ROLE.crear) ? await handleTonerBnStatusTap(env, callbackQuery, letter) : insufficientRoleAlert();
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
		} else if (kind === 'ti') {
			if (!hasRole(role, ACTION_ROLE.listar)) {
				alert = insufficientRoleAlert();
			} else {
				await handleTonerInformePrompt(env, chatId, role);
			}
		} else if (kind === 'tp' && rest[0]) {
			// rest here is [ip, page] -- 'tp' has no domain letter, so `letter`
			// itself holds the ip and rest[0] the page (decodeCb's 2nd part).
			const page = Number(rest[0]) || 1;
			const { text, markup } = await buildTonerListarPage(env, letter!, page);
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
		} else if (kind === 'm') {
			await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, MENU_PROMPT, {
				reply_markup: domainMenuKeyboard(),
				parse_mode: MENU_PROMPT_PARSE_MODE,
			});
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
				const { text, markup } = await buildListarEntry(env, route.domain);
				await editMessageText(env.TELEGRAM_BOT_TOKEN, chatId, messageId, text, { reply_markup: markup });
			} else if (route.action === 'consultar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, consultarPromptText(route.domain), { reply_markup: { force_reply: true } });
			} else if (route.action === 'crear') {
				await startCrear(env, userId, chatId, route.domain, role);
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
			const isReportesActualizarPrompt = message.reply_to_message.text === REPORTES_ACTUALIZAR_PROMPT;
			try {
				if (consultarDomain) {
					if (isCancelWord(message.text)) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Consulta cancelada.', { reply_markup: keyboard([menuButtonRow()]) });
					} else {
						await handleConsultar(env, chatId, consultarDomain, message.text.trim(), role);
					}
				} else if (isTonerListarPrompt) {
					if (isCancelWord(message.text)) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Consulta cancelada.', { reply_markup: keyboard([menuButtonRow()]) });
					} else {
						await handleTonerListarReply(env, chatId, message.text.trim(), role);
					}
				} else if (isReportesActualizarPrompt) {
					if (isCancelWord(message.text)) {
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, 'Consulta cancelada.', { reply_markup: keyboard([menuButtonRow()]) });
					} else {
						await handleReportesActualizarReply(env, userId, chatId, message.text.trim(), role);
					}
				} else {
					await handleFlowReply(env, userId, chatId, message, role);
				}
			} catch (err) {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, GENERIC_ERROR, { reply_markup: keyboard([menuButtonRow()]) });
				console.error(err);
			}
			return new Response('ok');
		}

		// Plain text (no "Responder") while a flow waits for typed input is taken
		// as the answer to its open prompt; slash commands always run as commands.
		// Borrar and any flow already holding a value wait for a button instead,
		// so plain text there keeps its usual meaning (an equipo lookup).
		if (!message.text.trim().startsWith('/')) {
			const openFlow = await getFlow(env.FLOW_KV, userId);
			if (openFlow?.promptMessageId && openFlow.kind !== 'delete' && openFlow.value === undefined) {
				try {
					await handleFlowReply(env, userId, chatId, { ...message, reply_to_message: { message_id: openFlow.promptMessageId } }, role);
				} catch (err) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, GENERIC_ERROR, { reply_markup: keyboard([menuButtonRow()]) });
					console.error(err);
				}
				return new Response('ok');
			}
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
			} else if (command === '/admin_seed_stock_por_impresora') {
				// TEMPORARY: one-time data seed. Writes "Stock de Consumibles" in the
				// per-printer (IP) shape (IP, MODELO, NEGRO, AZUL, ROSA, AMARILLO,
				// ULTIMA ACTUALIZACION) from the real, known-good original 16-unit
				// dataset -- NOT a transformation of whatever is currently in the
				// sheet, since an earlier migration already collapsed that data down
				// to a per-MODELO+COLOR pool (losing which IP each unit belonged to).
				// Idempotent: safe to run more than once (a no-op once already
				// seeded). Remove this branch once run in production and confirmed.
				// See seedStockPorImpresora's doc comment for the exact source data.
				if (!hasRole(role, 'admin')) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, INSUFFICIENT_ROLE);
				} else {
					const accessToken = await getGoogleAccessToken(env.GOOGLE_CLIENT_EMAIL, env.GOOGLE_PRIVATE_KEY);
					const result = await seedStockPorImpresora(accessToken, env.SHEET_ID);

					if (result.status === 'already-seeded') {
						await sendMessage(
							env.TELEGRAM_BOT_TOKEN,
							chatId,
							'"Stock de Consumibles" ya está en el formato por impresora (IP, MODELO, NEGRO, AZUL, ROSA, AMARILLO, ULTIMA ACTUALIZACION). No hice ningún cambio.',
						);
					} else {
						const totalUnidades = result.rows.reduce((sum, r) => sum + r.negro + r.azul + r.rosa + r.amarillo, 0);
						const lines = [
							`Sembré "Stock de Consumibles" en el formato por impresora: ${result.rows.length} impresora(s), ${totalUnidades} unidad(es) en total.`,
							...result.rows.map(
								(r) => `• ${r.ip} (${r.modelo}): negro=${r.negro}, azul=${r.azul}, rosa=${r.rosa}, amarillo=${r.amarillo}`,
							),
						];
						await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join('\n'));
					}
				}
			} else if (command === '/nt') {
				await handleTonerCrearPrompt(env, userId, chatId, role);
			} else if (command === '/lt') {
				await handleTonerListarPrompt(env, chatId, role);
			} else if (command === '/it') {
				await handleTonerInformePrompt(env, chatId, role);
			} else if (command === '/ur') {
				await handleReportesActualizarPrompt(env, chatId, role);
			} else if (command === '/lr') {
				await handleReportesListar(env, chatId, role);
			} else if (command === '/nr') {
				await handleReportesCrearPrompt(env, userId, chatId, role);
			} else if (command === '/gk') {
				await handleStockAgregarPrompt(env, userId, chatId, role);
			} else if (command === '/lk') {
				await handleStockListar(env, chatId, role);
			} else if (command === '/menu') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, MENU_PROMPT, {
					reply_markup: domainMenuKeyboard(),
					parse_mode: MENU_PROMPT_PARSE_MODE,
				});
			} else if (command === '/consultar' || command === '/editar') {
				await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, DEPRECATION_NOTICE, { reply_markup: keyboard([menuButtonRow()]) });
			} else if (!command.startsWith('/')) {
				// No leading slash: treat the whole message as an equipo control
				// number and consult it directly, no /ce needed.
				await handleConsultar(env, chatId, DOMAINS.equipo, message.text.trim(), role);
			} else {
				const route = resolveAlias(command);
				if (!route) {
					await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, MENU_PROMPT, {
						reply_markup: domainMenuKeyboard(),
						parse_mode: MENU_PROMPT_PARSE_MODE,
					});
				} else if (route.action === 'consultar') {
					// parts[1] alone would silently truncate a space-separated multi-key
					// query (e.g. "/ce EQ-01 EQ-05") to just its first key -- join
					// everything after the command instead.
					await handleConsultar(env, chatId, route.domain, parts.slice(1).join(' ') || undefined, role);
				} else if (route.action === 'editar') {
					await handleEditar(env, chatId, route.domain, parts, role);
				} else if (route.action === 'listar') {
					await handleListar(env, chatId, route.domain);
				} else {
					await startCrear(env, userId, chatId, route.domain, role);
				}
			}
		} catch (err) {
			await sendMessage(env.TELEGRAM_BOT_TOKEN, chatId, GENERIC_ERROR, { reply_markup: keyboard([menuButtonRow()]) });
			console.error(err);
		}

		return new Response('ok');
	},
};
