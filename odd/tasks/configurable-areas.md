# Configurable áreas, timezone and toner threshold

Move institution-specific data out of code so the public repo carries only demo values and each
deployment configures its own. Áreas come from a sheet tab; timezone and threshold from Worker vars.

## Specs

- S1 — Áreas tab (L1, L2, L3): the bot reads equipo áreas from a sheet tab named exactly `Áreas`,
  columns A:C with header row `PREFIJO | NOMBRE | ETIQUETA`, row order = button order. PREFIJO builds
  the No. Control (`PREFIJO-NNN`, MAX+1 as today); NOMBRE is only the DIRECCION fallback (pickDireccion
  keeps learning from existing rows first); ETIQUETA is the short button label (`PREFIJO — ETIQUETA`).
- S2 — Fallback (L1): when the `Áreas` tab does not exist, the bot uses the demo áreas currently in
  `src/equipoControl.ts` (DA, DG, DJ, DPL, DOPS, DPF, DTIC, VIS), so the public repo works as a demo.
- S3 — Invalid tab (L1): if the tab exists but is wrong (header mismatch, no data rows, empty/invalid
  or duplicate PREFIJO, empty NOMBRE) the bot tells the user clearly in chat and does not start or
  continue the Crear equipo flow; it never silently falls back to demo áreas.
- S4 — Vars (L1, L2): optional Worker vars `TIMEZONE` (default `America/Mexico_City`) and
  `LOW_TONER_THRESHOLD` (default `20`) replace the hardcoded values; invalid values fall back to the
  defaults. With no configuration the behavior is identical to today.
- S5 — README (L3): "anotemos los cambios y esta sugerencia de uso en el readme": document the `Áreas`
  tab (format, column meaning, fallback, errors), the vars, and the usage advice "create the `Áreas`
  tab before deploying, otherwise the bot shows the demo áreas". Only fictitious example data.
- S6 — Privacy: no real institution área, prefix or IP may be written anywhere in the repo.

## Tasks

- T1 — S1-S6 implementation + tests + README — gentle-ai-worker (context backstop) + parent fix (400 only when 'Unable to parse range') — commit: cb02e10 (796 tests pass)

## Log

- L1 (user): "si, opcion A" — option A = `Áreas` sheet tab with demo fallback, plus timezone and toner
  threshold as Worker vars.
- L2 (user): "la nueva pestaña se llamaria areas y con la data brindada seria todo e ajuste?" →
  answer: same defaults as today, nothing else to configure.
- L3 (user, verbatim): "Áreas, ya continuemos con el paso 2
  y anotemos los cambios y esta sugerencia de uso en el readme"
- D1: tab name exactly `Áreas`; header `PREFIJO`, `NOMBRE`, `ETIQUETA`.
