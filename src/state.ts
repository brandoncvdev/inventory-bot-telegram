import type { DomainId } from './domains';

/**
 * Which guided flow is in flight: editing a field, creating a new ip-libre
 * row, deleting one, capturing a new toner reading ('toner' -- see
 * tonerStage/tonerTipo below), advancing ANY open report (tinta's
 * levantamiento/entrega, or limpieza/correctivo's inicio/cierre) through
 * "Actualizar reporte" ('reporte' -- see reporteStage/reporteRowNumber/
 * reporteColor below), resolving a printer for a manual Stock seed
 * ('stock' -- a single force_reply for the printer identifier; once
 * resolved, no FlowState survives -- cartridge color and the write itself
 * happen via a direct button tap, same as the low-stock follow-up's
 * Pedir/Usar buttons), or creating a new limpieza/correctivo report
 * ('reporteCrear' -- see reporteCrearStage below: 'ip' resolves the printer,
 * then a motivo button starts 'detalle' (correctivo only) or 'numero'
 * (both motivos end here -- the # de reporte is asked last, right before
 * the Confirmar/Cancelar summary)), or creating a new equipo ('equipoCrear'
 * -- see equipoCrearStage below: an Área button (which auto-assigns the No.
 * Control), then Usuario, then an IP picked from IPs Libres, then
 * Confirmar/Cancelar).
 */
export type FlowKind = 'edit' | 'create' | 'delete' | 'toner' | 'reporte' | 'stock' | 'reporteCrear' | 'equipoCrear';

/** Which step of the toner Crear flow is in progress (kind 'toner' only). */
export type TonerStage = 'ip' | 'values';

/** Which step of the Reportes "Actualizar reporte" flow is in progress (kind
 * 'reporte' only). Two distinct lifecycles share this one flow: tinta's
 * 'levantamiento' (captures the proveedor's report number, ESTADO pendiente
 * de pedido -> esperando entrega) and 'entrega' (captures the delivery date,
 * ESTADO esperando entrega -> entregado); limpieza/correctivo's 'inicio'
 * (captures the fecha de inicio, ESTADO pendiente -> en proceso) and 'cierre'
 * then 'cierre-observaciones' (captures the fecha de cierre, then optional
 * observaciones, ESTADO en proceso -> cerrado). Which pair applies is decided
 * by the selected report's TIPO, not by the stage name alone -- see index.ts's
 * beginReporteUpdate.
 *
 * 'entrega'/'inicio'/'cierre' each start life as a button screen (Usar hoy /
 * Escribir otra fecha) rather than an immediate force_reply -- date-typing is
 * now the exception, not the default, per live-testing feedback. Tapping
 * "Usar hoy" feeds today's date through the exact same validation+summary
 * code as a manually-typed one; only "Escribir otra fecha" sends a
 * force_reply.
 *
 * 'numero' is the "Agregar # de reporte" side path (any TIPO): offered on the
 * entrega/inicio/cierre date screen when the report's # REPORTE PROVEEDOR is
 * blank; it captures only the number (force_reply, then Confirmar) and writes
 * only that column via recordNumeroReporte -- no ESTADO/fecha change. It is
 * also started from the Listar card's "Agregar # de reporte" (kind 'rva').
 *
 * 'editar' is the Listar card's "Editar reporte" text path (descripción or
 * notas, see reporteEditCampo): force_reply, then Confirmar, writing only that
 * column via updateReporteCampo -- never ESTADO, fechas or the # de reporte. */
export type ReporteStage = 'levantamiento' | 'entrega' | 'inicio' | 'cierre' | 'cierre-observaciones' | 'numero' | 'editar';

/** Which step of the Reportes "Crear reporte" flow is in progress (kind
 * 'reporteCrear' only): 'ip' resolves the printer (mirrors tonerStage 'ip');
 * once resolved, a motivo button tap (Limpieza G. y Mantenimiento / Correctivo)
 * either goes straight to 'numero' (limpieza has no further detail to type)
 * or starts 'detalle' first (correctivo's free-text detail, e.g. "ADF
 * presenta fallas") before falling through to 'numero' too. Both motivos
 * converge on 'numero' -- the # de reporte (typed by hand) is always the
 * last thing asked, right before the Confirmar/Cancelar summary. It is
 * optional: an "Omitir" button (kind 'rco') continues with a blank number.
 * Tinta also reaches 'numero' (after its color tap), but a typed number or
 * Omitir creates the tinta report right away -- no Confirmar step. */
export type ReporteCrearStage = 'ip' | 'detalle' | 'numero';

/** Which step of the Equipos "Crear" flow is in progress (kind 'equipoCrear'
 * only): 'area' is an inline button picker of EQUIPO_AREAS (tapping one
 * assigns the next No. Control for its prefix); 'usuario' is a force_reply
 * step; 'ip' is an inline button picker listing the rows of IPs Libres
 * (tapping one fills `value` and shows the Confirmar/Cancelar summary). */
export type EquipoCrearStage = 'area' | 'usuario' | 'ip';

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
	 * 'reporteCrear': unused at stage 'ip'; the resolved printer's IP from stage 'detalle' onward.
	 * 'equipoCrear': unused at stage 'area'; from stage 'usuario' onward, the No. Control last shown to the
	 * user -- only a display value: confirm recomputes it from fresh rows (see equipoCrearArea). */
	key: string;
	/** 'edit' only. */
	fieldId?: string;
	/** 'edit' only, button-limited fields (impresora Tipo, Dirección): the
	 * options offered at field-pick time, so an 'ev' tap's index always
	 * resolves against the exact list the user saw. */
	editChoices?: string[];
	chatId: number;
	promptMessageId: number;
	/**
	 * 'edit': the new field value. 'create': the new IP, once validated.
	 * 'toner' (stage 'values' only): the raw, already-validated reply text
	 * (e.g. "80" or "80 30 20 90"), re-parsed at confirm time.
	 * 'reporte' (stage 'cierre-observaciones' only): the observaciones text,
	 * or '' if the user opted out (typed "-") -- the fecha de cierre itself
	 * lives in reporteFechaCierre, decided one stage earlier.
	 * 'reporteCrear' (stage 'numero' only): the # de reporte, typed by hand,
	 * or '' when the user tapped Omitir (limpieza/correctivo; tinta never sets it).
	 * 'reporte' (stage 'numero' only): the # de reporte being added later.
	 * (correctivo's detalle, captured one stage earlier, lives in
	 * reporteCrearDetalle instead -- see its own doc comment for why.)
	 * 'equipoCrear' (stage 'ip' only): the IP tapped in the picker, unset until
	 * then -- so the shared confirm handler's "value must be set" guard also
	 * rejects a Confirmar that somehow arrives before an IP was picked.
	 */
	value?: string;
	/** 'toner' only: which step of the Crear flow is in progress. */
	tonerStage?: TonerStage;
	/** 'toner' only, COLOR printers at stage 'values': the colors captured so
	 * far, space-separated in Negro/Azul/Rosa/Amarillo order (e.g. "80 45"),
	 * while the remaining ones are still being asked one at a time. `value`
	 * stays unset until all four are in, so Confirmar can't fire on a partial reading. */
	tonerParcial?: string;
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
	 * Always blank for limpieza/correctivo (COLOR is a tinta-only concept). */
	reporteColor?: string;
	/** 'reporte' only, limpieza/correctivo's cierre lifecycle: the fecha de
	 * cierre, decided at stage 'cierre' (today's date via the "Usar hoy" tap,
	 * or a manually-typed one) and carried forward through stage
	 * 'cierre-observaciones' to the confirm step -- kept separate from
	 * `value`, which holds the observaciones once that stage is reached. */
	reporteFechaCierre?: string;
	/** 'reporte' + stage 'editar' only: which text field is being edited
	 * (`value` holds the new text once typed). Color is edited by a direct
	 * button tap (kind 'rvc') instead, so it never needs a flow. */
	reporteEditCampo?: 'descripcion' | 'notas';
	/** 'reporteCrear' only: which step of "Crear reporte" is in progress. */
	reporteCrearStage?: ReporteCrearStage;
	/** 'reporteCrear' only: which motivo was tapped ('tinta', 'limpieza' or
	 * 'correctivo'), carried forward from the motivo-pick step so the later
	 * 'numero' stage and the confirm step know which create* function to call
	 * and how to word the summary. */
	reporteCrearMotivo?: 'tinta' | 'limpieza' | 'correctivo';
	/** 'reporteCrear' + motivo 'tinta' only: the cartridge color tapped (rck),
	 * carried to the optional 'numero' step that then creates the report. */
	reporteCrearColor?: string;
	/** 'reporteCrear' only, correctivo motivo: the free-text detalle, captured
	 * at stage 'detalle' and carried forward through stage 'numero' -- kept in
	 * its own field (rather than in `value`) since 'numero' needs to overwrite
	 * `value` with the # de reporte while still remembering the detalle for
	 * the confirm-step summary and the final createCorrectivoReport call. */
	reporteCrearDetalle?: string;
	/** 'equipoCrear' only: which step of the Equipos Crear flow is in progress. */
	equipoCrearStage?: EquipoCrearStage;
	/** 'equipoCrear' only: the Usuario, captured at stage 'usuario' and carried
	 * forward to the confirm step (kept out of `value`, which holds the IP). */
	equipoCrearUsuario?: string;
	/** 'equipoCrear' only: the tapped área's No. Control prefix (e.g. 'DPF'),
	 * set at stage 'area'. Only the prefix is kept -- the No. Control and
	 * DIRECCION are both re-derived from fresh rows at confirm time, so a row
	 * added meanwhile can never make this flow write a duplicate key. */
	equipoCrearArea?: string;
	/** 'stock' only: 'instalar' when the flow was started from Stock → Instalar
	 * tóner (the color tap then consumes 1 unit via the su/sc confirm step);
	 * unset means the original Agregar stock flow (the color tap adds 1 unit);
	 * 'ajustar' is Stock → Ajustar stock (an inventory-error correction: a
	 * signed delta plus a motivo, confirmed via 'y' and applied by adjustStock). */
	stockAccion?: 'instalar' | 'ajustar';
	/** 'stock' + stockAccion 'ajustar' only: the color tapped (kx), set once the
	 * printer is resolved -- its presence marks the flow as past the IP step and
	 * waiting for the "delta motivo" reply (key holds the printer's IP). */
	stockAjusteColor?: string;
	/** 'stock' + 'ajustar' only: the validated non-zero signed delta, set with
	 * the confirm screen (`value` then holds the raw reply text). */
	stockAjusteDelta?: number;
	/** 'stock' + 'ajustar' only: the required motivo, set with the confirm screen. */
	stockAjusteMotivo?: string;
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
