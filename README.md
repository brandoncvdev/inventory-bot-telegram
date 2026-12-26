# Telegram Inventory Bot

Bot de Telegram para gestionar el inventario de TI de una organización (equipos, servidores,
impresoras, IPs libres, tóner, stock de consumibles y reportes a proveedor) usando **Google Sheets
como base de datos** y **Cloudflare Workers** como backend serverless.

Nació para reemplazar el flujo de "abrir la hoja de cálculo, buscar la fila y editarla a mano" por
conversaciones guiadas con botones desde el celular, sin perder la hoja como fuente de verdad que el
equipo ya usaba.

> Estado: en uso interno y en desarrollo activo. La interfaz del bot está en español.

---

## Qué se logró

- **Cero infraestructura propia**: un Worker de Cloudflare + una hoja de Google + KV para el estado
  de las conversaciones. Sin servidores, sin base de datos que administrar.
- **La hoja sigue siendo la fuente de verdad**: el bot lee y escribe sobre las mismas pestañas que el
  equipo usa a diario; quien no use el bot no pierde nada.
- **Flujos guiados con botones** en lugar de comandos con sintaxis rígida: elegir área, IP libre,
  color de tóner, estado de un reporte, etc., desde teclados inline.
- **Control de acceso por roles** (`viewer` / `editor` / `admin`) con allow-list de usuarios de
  Telegram, que falla cerrado ante roles desconocidos.
- **Auditoría automática** de cada alta, edición, baja y movimiento de stock en una pestaña propia.
- **Escrituras defensivas**: las filas se ubican por clave (nunca por número de fila guardado), se
  revalida el estado antes de escribir y se verifica que los encabezados de la hoja no hayan cambiado.
- **Suite de pruebas amplia**: ~600 casos con Vitest sobre el runtime de Workers
  (`@cloudflare/vitest-plugin`).

---

## Funcionalidades

### Inventario

| Dominio | Pestaña de la hoja | Acciones |
| --- | --- | --- |
| Equipos | `Inventario Equipos` | Consultar, Editar, Listar (filtro por dirección), Crear |
| Servidores | `Servidores` | Consultar, Editar, Listar |
| Impresoras | `Impresoras` | Consultar, Editar, Listar |
| IPs libres | `IPs Libres` | Listar, Crear, Borrar (admin) |

- **Búsqueda flexible de equipos**: por No. de control, IP exacta, parte del nombre de usuario o
  último octeto de la IP; también varias búsquedas separadas por coma. Escribir texto sin comando ya
  hace una búsqueda de equipo.
- **Alta de equipo guiada**: se elige el área, el No. de control se asigna automáticamente (siguiente
  consecutivo del área), se escribe el usuario y se elige una IP de la lista de IPs libres; al
  confirmar, la IP se retira de esa lista.
- **Validación de IPv4** en campos de IP; las IPs libres se insertan ordenadas.
- **"Ver más"** en la ficha del equipo para las columnas de detalle de hardware (marca, modelo, RAM,
  disco, S.O., etc.) sin saturar la vista principal.

### Tóner

- Registro de lecturas por impresora (negro, y para color: azul, rosa, amarillo), color por color con
  botones rápidos *Bien* / *Bajo*.
- Umbral de tóner bajo (20 %): al detectarlo, el bot muestra el stock disponible para ese equipo y
  sugiere stock compatible (mismo modelo de cartucho) de otras impresoras, con atajo para pedir al
  proveedor.
- Historial de lecturas e **informe CSV** descargable desde el chat.

### Stock de consumibles

- Listar stock por impresora y color.
- **Agregar stock**, **Instalar tóner** (descuenta una unidad) y **Ajustar stock** (suma o resta con
  motivo obligatorio, para corregir errores de inventario; queda registrado aparte en la auditoría).

### Reportes a proveedor

- Tres tipos con su propio ciclo de vida:
  - **Tinta**: `pendiente de pedido` → `esperando entrega` → `entregado`
  - **Limpieza / Correctivo**: `pendiente` → `en proceso` → `cerrado`
- Filtros al listar: *Pendientes*, *En proceso*, *Cerrados*, *Todos*.
- Número de reporte del proveedor **opcional al crear** (botón *Omitir*), que se puede agregar después
  desde la ficha del reporte.
- Fechas con atajo "Usar hoy" o fecha escrita.

### Seguridad y control

- Validación del header `X-Telegram-Bot-Api-Secret-Token` en el webhook (401 si no coincide).
- Allow-list `ALLOWED_USER_IDS` con rol por usuario:

| Rol | Permisos |
| --- | --- |
| `viewer` | consultar, listar |
| `editor` | + editar, crear |
| `admin` | + borrar |

- Pestaña `Auditoría` (se crea sola): fecha, usuario, acción, dominio, clave y detalle. Un fallo al
  auditar nunca bloquea la acción del usuario.

---

## Arquitectura

```
Telegram ──webhook──▶ Cloudflare Worker (src/index.ts)
                         │
                         ├── Google Sheets API v4  (datos: inventario, tóner, stock, reportes, auditoría)
                         │      └── auth: service account, JWT RS256 firmado con WebCrypto
                         └── Workers KV (FLOW_KV)  (estado de la conversación, TTL 5 min)
```

| Archivo | Responsabilidad |
| --- | --- |
| `src/index.ts` | Handler del webhook, ruteo de comandos y callbacks, menús y flujos guiados |
| `src/domains.ts` | Esquema de dominios y campos, alias de comandos, helpers de rangos |
| `src/sheets.ts` | Cliente REST de Sheets: lectura, búsqueda, alta/baja de filas, chequeo de encabezados |
| `src/google-auth.ts` | Token de acceso de Google con service account (sin SDK) |
| `src/telegram.ts` | Llamadas a la Bot API, teclados inline, `callback_data` (límite 64 bytes), envío de CSV |
| `src/state.ts` | Estado del flujo por usuario en KV |
| `src/roles.ts` | Parseo y jerarquía de roles |
| `src/audit.ts` | Registro de auditoría |
| `src/toner.ts`, `src/tonerReport.ts` | Lecturas de tóner e informe CSV |
| `src/stock.ts` | Stock de consumibles por impresora |
| `src/reportes.ts` | Ciclo de vida de reportes |
| `src/equipoControl.ts` | Áreas y consecutivo de No. de control |
| `src/ip.ts` | Validación y orden de IPv4 |

Decisiones de diseño relevantes:

- **Sin SDKs pesados**: Google y Telegram se consumen por REST con `fetch`, lo que mantiene el Worker
  liviano.
- **El estado guarda claves, no números de fila**: si alguien edita la hoja en paralelo, el bot vuelve
  a encontrar la fila correcta antes de escribir.
- **Un flujo activo por usuario** con expiración; `cancelar` o ❌ lo abortan en cualquier paso.

---

## Requisitos

- Cuenta de Cloudflare (Workers + KV).
- Proyecto de Google Cloud con **Google Sheets API** habilitada y una **service account**.
- Un bot de Telegram creado con [@BotFather](https://t.me/BotFather).
- Node.js 22+ y npm.

## Estructura esperada de la hoja

La hoja debe tener estas pestañas con sus encabezados en la fila 1 (el bot verifica que coincidan
antes de editar):

| Pestaña | Columnas |
| --- | --- |
| `Inventario Equipos` | USUARIO, IP, MAC ADDRESS, HOSTNAME, DIRECCION, SUBDIRECCION, NO. CONTROL, + columnas de detalle (ver `src/domains.ts`) |
| `Servidores` | IP, NOMBRE, SISTEMA, ULTIMA ACTUALIZACION, ESTADO, DIRECCION, NOTAS |
| `Impresoras` | IP, UBICACION, SERIE, MARCA, MODELO, TIPO, # CONTROL, DIRECCION |
| `IPs Libres` | IP LIBRE, ULTIMA ACTUALIZACION |
| `Lecturas de Tóner` | FECHA, IP, NEGRO %, AZUL %, ROSA %, AMARILLO %, CAPTURADO POR |
| `Stock de Consumibles` | IP, MODELO, NEGRO, AZUL, ROSA, AMARILLO, ULTIMA ACTUALIZACION |
| `Reportes` | FECHA, IP, TIPO, COLOR, DESCRIPCION, ESTADO, FECHA LEVANTAMIENTO, # REPORTE PROVEEDOR, FECHA ENTREGA, NOTAS |
| `Auditoría` | Se crea automáticamente |

Compartí la hoja con el email de la service account con permiso de **Editor**.

## Puesta en marcha

```bash
npm install
cp .dev.vars.example .dev.vars   # completar con valores reales; nunca se commitea
npm run dev                      # wrangler dev en http://localhost:8787
```

Variables (ver `.dev.vars.example`):

| Variable | Descripción |
| --- | --- |
| `GOOGLE_CLIENT_EMAIL` | Email de la service account |
| `GOOGLE_PRIVATE_KEY` | Clave privada PEM de la service account (acepta `\n` escapados) |
| `TELEGRAM_BOT_TOKEN` | Token del bot |
| `ALLOWED_USER_IDS` | `id:rol` separados por coma, p. ej. `111111111:admin,222222222:viewer` |
| `WEBHOOK_SECRET` | Secreto compartido con Telegram para validar el webhook |
| `SHEET_ID` | ID de la hoja (lo que va entre `/d/` y `/edit` en la URL) |

## Despliegue

1. Crear el namespace de KV y poner su id en `wrangler.jsonc` (binding `FLOW_KV`):
   ```bash
   npx wrangler kv namespace create FLOW_KV
   ```
2. Cargar los secrets:
   ```bash
   npx wrangler secret put GOOGLE_CLIENT_EMAIL
   npx wrangler secret put GOOGLE_PRIVATE_KEY
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put ALLOWED_USER_IDS
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put SHEET_ID
   ```
3. Desplegar:
   ```bash
   npm run deploy
   ```
4. Registrar el webhook en Telegram con el mismo secreto:
   ```bash
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<tu-worker>.workers.dev/" \
     -d "secret_token=<WEBHOOK_SECRET>"
   ```
5. Publicar el menú de comandos de Telegram:
   ```bash
   TELEGRAM_BOT_TOKEN=<TOKEN> npm run set-commands
   ```

## Uso rápido

- `/menu` abre el menú principal (cualquier comando desconocido también lo abre).
- Escribir texto sin `/` busca un equipo.
- Atajos: `/<acción><dominio>` con acción `c` (consultar), `e` (editar), `l` (listar), `n` (crear) y
  dominio `e` (equipo), `s` (servidor), `i` (impresora), `f` (IP libre). Ej.: `/ne` crea un equipo.
- Tóner: `/nt` nueva lectura, `/lt` historial, `/it` informe.
- Reportes: `/nr` crear, `/lr` listar, `/ur` actualizar.
- Stock: `/gk` agregar, `/lk` listar.

## Pruebas

```bash
npm test               # Vitest sobre el runtime de Workers
npm run format:check   # Prettier
```

## Limitaciones conocidas

- Interfaz solo en español; zona horaria fija en `America/Mexico_City`.
- Las áreas y prefijos del No. de control están definidos en código (`src/equipoControl.ts`); las de
  este repo son de ejemplo y hay que adaptarlas a cada organización.
- El token de Google se pide en cada request (sin caché).
- `src/index.ts` concentra todos los flujos y es candidato a dividirse por dominio.
- Google Sheets no es transaccional: dos ediciones simultáneas de la misma fila pueden pisarse, aunque
  el bot revalida estado y encabezados antes de escribir.

## Datos de ejemplo

Todas las IPs, áreas y registros que aparecen en el código y los tests son ficticios. No se incluyen
datos de ningún inventario real.

## Licencia

[MIT](LICENSE) © 2026 Brandon Castillo Villa
