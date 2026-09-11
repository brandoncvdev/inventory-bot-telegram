import type { DomainId } from './domains';

/**
 * Which guided flow is in flight: editing a field, creating a new ip-libre
 * row, deleting one, capturing a new toner reading ('toner' -- see
 * tonerStage/tonerTipo below), advancing ANY open report (tinta's
 * levantamiento/entrega, or limpieza/mantenimiento's inicio/cierre) through
 * "Actualizar reporte" ('reporte' -- see reporteStage/reporteRowNumber/
 * reporteColor below), resolving a printer for a manual Stock seed
 * ('stock' -- a single force_reply for the printer identifier; once
 * resolved, no FlowState survives -- cartridge color and the write itself
 * happen via a direct button tap, same as the low-stock follow-up's
 * Pedir/Usar buttons), or creating a new limpieza/mantenimiento report
 * ('reporteCrear' -- see reporteCrearStage below: same "resolve printer via
 * force_reply, then a direct button tap" shape as 'stock' for the ip step,
 * plus one extra force_reply + Confirmar/Cancelar step for mantenimiento's
 * free-text detalle).
 */
export type FlowKind = 'edit' | 'create' | 'delete' | 'toner' | 'reporte' | 'stock' | 'reporteCrear';

/** Which step of the toner Crear flow is in progress (kind 'toner' only). */
export type TonerStage = 'ip' | 'values';

/** Which step of the Reportes "Actualizar reporte" flow is in progress (kind
 * 'reporte' only). Two distinct lifecycles share this one flow: tinta's
 * 'levantamiento' (captures the proveedor's report number, ESTADO pendiente
 * de pedido -> esperando entrega) and 'entrega' (captures the delivery date,
 * ESTADO esperando entrega -> entregado); limpieza/mantenimiento's 'inicio'
 * (captures the fecha de inicio, ESTADO pendiente -> en proceso) and 'cierre'
 * (captures the fecha de cierre + optional observaciones, ESTADO en proceso
 * -> cerrado). Which pair applies is decided by the selected report's TIPO,
 * not by the stage name alone -- see index.ts's beginReporteUpdate. */
export type ReporteStage = 'levantamiento' | 'entrega' | 'inicio' | 'cierre';

/** Which step of the Reportes "Crear reporte" flow is in progress (kind
 * 'reporteCrear' only): 'ip' resolves the printer (mirrors tonerStage 'ip');
 * once resolved, a direct button tap either writes a limpieza report right
 * away or starts the 'detalle' step, which force_replies for mantenimiento's
 * free-text detail before its own Confirmar/Cancelar step. */
export type ReporteCrearStage = 'ip' | 'detalle';

/**
 * KV-backed guided flow state (edit/create/delete), one active flow per user.
 *
 * Never stores `rowNumber` — the target row is always re-resolved by `key`
 * at write time (design decision D5), so a row insertion/deletion between
 * field-pick and confirm can never cause a write to the wrong row.
 */
export interface FlowState {
	v: 1;
	kind: FlowKind;
	domain: DomainId;
	/** 'edit'/'delete': the existing row's key. 'create': unused until the new value is captured.
	 * 'reporteCrear': unused at stage 'ip'; the resolved printer's IP once stage 'detalle' begins. */
	key: string;
	/** 'edit' only. */
	fieldId?: string;
	chatId: number;
	promptMessageId: number;
	/**
	 * 'edit': the new field value. 'create': the new IP, once validated.
	 * 'toner' (stage 'values' only): the raw, already-validated reply text
	 * (e.g. "80" or "80 30 20 90"), re-parsed at confirm time.
	 * 'reporte' (stage 'cierre' only): the raw reply text ("YYYY-MM-DD" or
	 * "YYYY-MM-DD observaciones..."), re-parsed at confirm time (same reasoning
	 * as 'toner' stage 'values' above).
	 * 'reporteCrear' (stage 'detalle' only): the free-text mantenimiento detalle.
	 */
	value?: string;
	/** 'toner' only: which step of the Crear flow is in progress. */
	tonerStage?: TonerStage;
	/** 'toner' only: the printer's TIPO, resolved once at the 'ip' step and
	 * carried forward so 'values' knows how many numbers to expect. */
	tonerTipo?: 'B/N' | 'COLOR';
	/** 'reporte' only: which step of "Actualizar reporte" is in progress. */
	reporteStage?: ReporteStage;
	/** 'reporte' only: the target row in the Reportes tab, resolved once when
	 * the report is selected (directly, or via the ambiguous pick list) and
	 * carried forward so the confirm step knows which row to update. Reportes
	 * rows are only ever appended and updated in place (never inserted/deleted
	 * mid-list, unlike ip-libre), so -- unlike D5's rowNumber rule for
	 * domain-config rows -- a cached rowNumber here can't go stale mid-flow;
	 * recordLevantamiento/recordEntrega/recordInicio/recordCierre still
	 * re-validate the row's ESTADO before writing, as defense in depth against
	 * a state change since select. */
	reporteRowNumber?: number;
	/** 'reporte' only: the report's COLOR, carried forward for display and to
	 * close the loop into Stock (addStockUnit) once entrega is recorded.
	 * Always blank for limpieza/mantenimiento (COLOR is a tinta-only concept). */
	reporteColor?: string;
	/** 'reporteCrear' only: which step of "Crear reporte" is in progress. */
	reporteCrearStage?: ReporteCrearStage;
	createdAt: number;
	expiresAt: number;
}

const TTL_SECONDS = 300;

function flowKey(userId: string): string {
	return `flow:${userId}`;
}

export async function getFlow(kv: KVNamespace, userId: string): Promise<FlowState | null> {
	const raw = await kv.get(flowKey(userId));
	if (!raw) return null;

	const flow = JSON.parse(raw) as FlowState;
	// D8: expiresAt is checked explicitly here rather than relying on KV's
	// expirationTtl alone — KV expiry is eventually consistent and has a 60s
	// floor, so this is the deterministic expiry mechanism.
	if (flow.expiresAt <= Date.now()) return null;

	return flow;
}

export async function putFlow(kv: KVNamespace, userId: string, flow: FlowState): Promise<void> {
	await kv.put(flowKey(userId), JSON.stringify(flow), { expirationTtl: TTL_SECONDS });
}

export async function clearFlow(kv: KVNamespace, userId: string): Promise<void> {
	await kv.delete(flowKey(userId));
}
