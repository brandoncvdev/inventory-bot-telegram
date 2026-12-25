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
- T2 — S3 Low-toner message + compatible stock — inline — commit: (this commit) S3 covered; 632 tests pass
- T3 — S4 Ajustar stock button/flow + audit — inline — commit: pending
- T4 — S1 Optional report number at creation + add later — inline — commit: pending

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
