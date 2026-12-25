# Reportes, stock y tóner: mejoras de UX

Four bot features requested together: optional report number at creation, reworked Reportes filters,
shorter low-toner message with compatible-stock hint, and an "Ajustar stock" action for inventory errors.

## Specs

- S1 — Report number at creation (L1, D1): "manejar la posibilidad de agregar el numero de reporte en general, la idea es ser flexible al usuario si es que requiere agregarlo al momento de la creacion del reporte". Decision: optional at creation for the 3 types (tinta, limpieza, correctivo) with an "Omitir" button; if skipped it can be added later. In tinta, entering it at creation does NOT change the state (stays "pendiente de pedido").
- S2 — Reportes filters (L1, D2): "ajustar el filtro de reportes, porque pendientes a veces mezcla reportes que ya estan cerrados y a su vez el filtro de entregados no muestra reportes cerrados solo entregados y basicamente es lo mismo pero con diferente nombre". Decision: filters "Pendientes / En proceso / Cerrados / Todos". Pendientes = pendiente, pendiente de pedido. En proceso = esperando entrega, en proceso. Cerrados = entregado + cerrado. Todos = everything.
- S3 — Low-toner message (L1, D3): "las lecturas de toner, solo indicaremos de manera corta y directa cuando hay nivel bajo de toner si hay stock: stock disponible para este equipo y en una segunda lineas como sugerencia: stock compatible disponible (modelo)". Decision preview: "⚠️ Negro 10%, por debajo del umbral.\nStock disponible para este equipo: 2\nSugerencia: stock compatible disponible (E73130): 3" with buttons [ Pedir al proveedor ] [ Menú ]. Compatible = other printers' stock rows with the same MODELO.
- S4 — Adjust stock (L1, D4): "poder ajustar el stock de un equipo en el mismo menu porque solo tenemos listar y agregar stock, este boton seria diferente a instalar toner con la diferencia del log, el ajustar stock es por error de inventario". Decision: add or subtract (+2 / -1) plus a reason ("motivo"); logged as an inventory adjustment, distinct from Instalar tóner.

## Tasks

- T1 — S2 Reportes filters — inline — commit: d06065e (S2 covered; 629 tests pass)
- T2 — S3 Low-toner message + compatible stock — inline — commit: 10097eb (S3 covered; 632 tests pass)
- T3 — S4 Ajustar stock button/flow + audit — gentle-ai-worker (context backstop) — commit: 328f1b5 + hardening follow-up; S4 covered; verify PASS; native review approved (review-d5e50a195557ca01)
- T4 — S1 Optional report number at creation + add later — gentle-ai-worker (context backstop) — commit: 407486d; S1 covered; 700 tests pass; verify PASS; native review approved (review-de6952aeb6b6f2db)

## Log

- L1 (user, verbatim): "hay que agregar unas features,
- manejar la posibilidad de agregar el numero de reporte en general, la idea es ser flexible al usuario si es que requiere agregarlo al momento de la creacion del reporte
- ajustar el filtro de reportes, porque pendientes a veces mezcla reportes que ya estan cerrados y a su vez el filtro de entregados no muestra reportes cerrados solo entregados y basicamente es lo mismo pero con diferente nombre
- las lecturas de toner, solo indicaremos de manera corta y directa cuando hay nivel bajo de toner si hay stock: stock disponible para este equipo y en una segunda lineas como sugerencia: stock compatible disponible (modelo)
- poder ajustar el stock de un equipo en el mismo menu porque solo tenemos listar y agregar stock, este boton seria diferente a instalar toner con la diferencia del log, el ajustar stock es por error de inventario"
- D1 (user choice): # de reporte — "Opcional al crear, para los 3 tipos".
- D2 (user choice): Filtros — "Pendientes / En proceso / Cerrados / Todos".
- D3 (user choice): Tóner bajo — "Corto + sugerencia compatible".
- D4 (user choice): Ajustar stock — "Sumar o restar (+2 / -1)" ("Escribís cuánto sumar o restar en vez de la cantidad final, más el motivo").
- E1: explorer map — filters at src/index.ts:2502-2531 (Pendientes startsWith('pendiente'), Entregados === 'entregado'); low-stock follow-up src/index.ts:1522-1546; stock menu src/index.ts:261-268; report creation src/index.ts:2210-2485.
- E2 (parent design for T3/S4, technical decisions):
  - Stock menu (`stockActionMenuKeyboard`, src/index.ts ~261) gets a new "Ajustar stock" button, callback kind `kj`, role `ACTION_ROLE.editar` (same gate as Instalar tóner). Existing buttons/order stay; Ajustar goes after Instalar tóner.
  - `kj` reuses `handleStockAgregarPrompt` with `stockAccion: 'ajustar'` (widen the `stockAccion` type in src/state.ts to `'instalar' | 'ajustar'`); every role re-check that today reads `flow.stockAccion === 'instalar' ? editar : crear` must treat 'ajustar' as `editar` too (index.ts ~1129, ~1383, prompt).
  - After the IP resolves, show the color keyboard (`stockAgregarColorKeyboard`, tap kind `kx`) with text `¿Qué tóner ajustas en ${ip}?`.
  - Tapping `kx:<color>:<ip>` (role editar) stores a fresh flow (kind 'stock', stockAccion 'ajustar', key=ip, new field `stockAjusteColor`) and sends a force_reply prompt: `Ajuste de ${Label} para ${ip} (stock actual: ${n}). Escribe cuánto sumar o restar y el motivo, por ejemplo: -1 conteo físico`.
  - Reply parsing: `^([+-]?\d+)\s+(.+)$` after trim; delta must be non-zero integer, motivo required (non-empty). Invalid → re-prompt with an error line, flow kept: `Formato inválido. Escribe un número distinto de 0 (con + o -) y el motivo, por ejemplo: -1 conteo físico`. If current + delta < 0 → `No puedes dejar el stock en negativo: hay ${n} de ${Label}.` and keep flow for retry.
  - Valid → confirm screen (Confirmar `y` / ❌ Cancelar `x`): `Ajustar ${Label} de ${ip}: ${before} → ${after} (${signedDelta}). Motivo: ${motivo}. ¿Confirmas?`; store delta + motivo in the flow.
  - Confirm `y` (flow.kind 'stock' && stockAccion 'ajustar'), role editar: new `adjustStock` in src/stock.ts re-reads the row and applies delta (upsert like addStock; refuses negatives, returning false), stamps ULTIMA ACTUALIZACION, updates MODELO like addStock. Then `logAction` with action 'editar', domain 'stock', key ip, detail `Ajuste de inventario ${modelo} ${color}: ${before} → ${after} (${signedDelta}). Motivo: ${motivo}` (distinct from Instalar's "Consumida 1 unidad…"). Do NOT widen audit.ts's action union. Reply: `Ajusté ${Label} de ${ip}: ${before} → ${after}.` with menu row. If adjustStock refuses (race) → tell the user nothing changed.
  - Cancel text for the flow stays as cancelMessageFor('stock').
- E3 (parent design for T4/S1, technical decisions):
  - Limpieza/correctivo creation: the existing numero step (`beginReportesCrearNumero`, prompt "Escribe el # de reporte:") becomes optional: prompt text `Escribe el # de reporte (opcional):` plus an inline "Omitir" button (new callback kind, e.g. `rco`, role crear, only valid while the reporteCrear flow is at stage 'numero'). Typing a number keeps today's behavior; Omitir continues to the same confirm screen with a blank number, shown as `# de reporte: (sin número)` (or omitted, matching the existing confirm layout), and creates the row with column H blank. Empty text is still rejected as today (the user taps Omitir instead).
  - Tinta creation (Reportes → Crear → Tinta → color tap `rck`): instead of creating immediately, the color tap stores the reporteCrear flow (motivo tinta + color) and sends the same optional numero prompt with Omitir. A typed number or Omitir then creates the tinta report exactly as today (no extra confirm screen, keeping tinta's one-tap shape), writing the number to column H when given. ESTADO stays `pendiente de pedido` either way (D1). `createTintaReport` gains an optional `numeroReporte`.
  - "Pedir al proveedor" (`sp`, from a low-toner follow-up) is unchanged: no number asked.
  - Adding the number later: "Actualizar reporte" offers an extra action `Agregar # de reporte` for any report that is not closed (`isReporteClosed` false) and whose column H is blank. It asks for the number (force_reply), confirms, writes only column H (no ESTADO/fecha change) and logs audit action 'editar', domain 'reporte' (match the existing reporte audit domain), detail `# de reporte: <n>`.
  - Tinta levantamiento when column H already has a number: skip the "# de reporte del proveedor" question and go straight to the levantamiento confirm using the existing number; when blank, behave exactly as today.
- E4: T4 deviation pending user decision — an open tinta report at 'pendiente de pedido' with blank H gets no "Agregar # de reporte" button; its number is added only via levantamiento (which also advances ESTADO). Native review advisories (non-blocking): duplicate tinta report on a double-delivered reply; no recovery hint when 'ra' is tapped twice.
