# LP Cine Vault 2.0 (app única)

App y servidor de películas y series en un solo instalador. Reemplaza a `lp-media-center` en instalaciones nuevas.

- Plan: https://claude.ai/artifact/LwAXHydAuHDxCP1aq1iR3C
- Diseño de la app y del instalador: https://claude.ai/artifact/9gmZppmm5XmYXwQpkV1R22

## Cómo se trabaja

- **Subagentes siempre con Sonnet** (pedido de la usuaria, 2026-12-07): el agente `cine-vault`, o cualquier otro con
  `model: "sonnet"`. Nunca con Opus. La sesión principal reparte, revisa e integra.
- Chat, interfaz y commits en español. Código, comentarios y nombres en inglés.
- Commit al terminar cada cambio. **Push solo cuando la usuaria lo pide**, avisándole si publica una versión.
- Commits sin `Co-Authored-By`: el mensaje es la novedad que se lee en la app.

## Repo público

Nunca subir claves, contraseñas, tokens, la clave de firma del APK, IP reales, nombres de personas, de usuario de Windows o
de la PC, mails ni capturas con esos datos. En tests y ejemplos, datos inventados. Los commits usan el mail privado de GitHub.
Si se copia código de un repo privado (`pelis-bot`, `media-bot`), revisarlo antes y traerlo sin su historial.

## Actualización dentro de la app: obligatoria en PC y celular

Va desde la primera versión publicada. Referencia: `lp-media-center`, sección "Repo público y actualizaciones".

1. **Publicar:** cada push a `main` corre los tests, compila las dos apps y publica `v0.1.<número de corrida>` con
   `LP-Cine-Vault-2.apk`, `LP-Cine-Vault-2-Setup.exe` y `version.json` (novedades, tamaño y SHA-256).
2. **Saber la versión:** la escribe el workflow en un archivo que no se commitea. Sin él, la app es de desarrollo y no busca.
3. **Avisar:** al abrir, cada 6 horas, y con "Buscar actualizaciones" en Ajustes.
4. **Actualizar ahora:** la parte nativa decide qué bajar, nunca la interfaz, y comprueba tamaño y SHA-256.
   - Windows: instala en silencio, actualiza también el servicio, conserva la configuración y reabre la app.
   - Android: baja el APK y abre el cartel de Android, que siempre pide confirmar.
5. **Novedades:** un diálogo con los cambios de la versión instalada. En Ajustes, solo la última, con "Ver versiones
   anteriores en GitHub". Sin historial en la app.
6. **Firma estable del APK:** clave fuera del repo, en los secretos `ANDROID_KEYSTORE_BASE64` y
   `ANDROID_KEYSTORE_PASSWORD`. Faltan cargar en este repo, antes de la primera versión.

## Estructura y comandos

Node 22 o más nuevo. Desde la carpeta del repo (rutas siempre entre comillas: la carpeta padre tiene un espacio).

| Comando | Qué hace |
|---|---|
| `npm ci` | Instala dependencias y baja el binario de Electron |
| `npm start` | Servicio y app juntos, sin empaquetar; al cerrar la app corta el servicio |
| `npm run backend` | Solo el servicio, sin supervisor, en `http://127.0.0.1:8797/api/status` |
| `npm run service` / `npm run service:stop` | El supervisor a mano / pedirle que frene todo |
| `npm run app` | Solo la app, sin empaquetar |
| `npm test` | Todos los tests (`node --test`), con carpetas temporales, puertos libres y programas simulados |
| `npm run dist` | Instalador `dist\LP-Cine-Vault-2-Setup.exe` (NSIS, por usuario, sin administrador) |
| `npm run preview` | La interfaz con un servicio simulado en `http://127.0.0.1:8899/?scenario=ok` (ver "Interfaz") |
| `npm run apk` | `dist\LP Cine Vault 2.0.apk`; firmado con `~/.lp-media-center-firma` si existe, si no de depuración |

- `backend/`: sin dependencias de npm, solo módulos nativos. `server.js` (rutas y programas; `createApp`, `createDefaultServer`),
  `service.js` (punto de entrada del servicio), `service-modules.js`, `service-log.js`, `service-lock.cjs`, `supervisor.js`,
  `paths.cjs` (carpeta de datos, puerto), `ports.cjs` (lee los puertos de la configuración del otro bot, solo lectura) y `bot/` (el bot de
  Telegram, ver "Bot de Telegram" más abajo).
- `electron/`: ventana, bandeja, `backend.cjs` (lanza y frena el servicio), `updater.cjs` (actualiza Windows).
- `ui/`: la interfaz nueva (ver "Interfaz" más abajo), sin paso de armado.
- `android/`: Capacitor, paquete `ar.lp.cinevault2`; `AppUpdater.java` y `LpNetworkPlugin.java` actualizan el APK.
- `scripts/`: versiones (`build-info`, `changelog`, `version-json`), `build-apk`, `firewall.ps1`, `reinstalar.ps1`.

**Identidad (convive con la app anterior sin tocarla):** paquete `lp-cine-vault-2`, `productName` y `.exe` "LP Cine Vault 2.0", appId
`ar.lp.cinevault2`, puerto **8797** (la anterior usa 8787), origen `app://lp-cine-vault-2`, datos en `%USERPROFILE%\.lp-cine-vault-2`
(`auth.json`, `features.json`, `orders.json`, `pausa.json`, `jellyfin.key`, `service.log`). Clave de firma local en `~/.lp-media-center-firma`, la misma de LP Media Center y LP Jellyfin Admin (alias `lp`).
De `%USERPROFILE%\.cine-vault\config.json` (la configuración del otro bot, el instalado) solo se leen, sin escribir, `ports`, `library`,
`monitor` y la clave de qBittorrent; **nunca** su token, personas, modo ni `mailboxKey`. Para pruebas, `LP_CINE_VAULT_DATA`,
`LP_CINE_VAULT_PORT` y `LP_CINE_VAULT_HOST` cambian carpeta, puerto y dirección (la app instalada no los usa).
`scripts/firewall.ps1` crea la regla "LP Cine Vault 2.0 (LAN y Tailscale)" para el 8797 (hay que correrla con administrador y el
OK de la usuaria; todavía no se corrió). Los datos de la app anterior (`.lp-media-center`) no se leen ni se migran.

## Servicio de fondo

Pedido de la usuaria: que el servidor ande sin ventana abierta. Usa **la sesión del usuario a propósito** (qBittorrent y
Jellyfin la necesitan): ni servicio de Windows ni tarea programada en esta etapa.

```text
app (Electron, bandeja) --lanza--> supervisor.js --levanta/vigila--> service.js --> módulos (http, ...)
   (mismo .exe con ELECTRON_RUN_AS_NODE=1, sueltos y sin ventana: cerrar la ventana o "Salir" no los corta)
```

- **Arranque:** la app instalada se registra con `--hidden` al iniciar sesión y, al abrir (con o sin ventana), lanza el
  supervisor (`startBackend` en `electron/backend.cjs`). Si ya hay un servicio, el supervisor nuevo termina solo.
- **Supervisor (`backend/supervisor.js`):** si el servicio se cae, lo levanta con espera creciente 1, 2, 5, 10, 20, 40 y 60 s
  (queda en 60), y vuelve a 1 s si anduvo 2 minutos seguidos. Un puerto ocupado por otro programa (el servicio sale con código 3)
  sigue la misma espera: no hay bucle rápido. El servicio se cierra si el supervisor muere (canal IPC), así nunca queda uno
  suelto sin vigilar.
- **Una sola instancia:** `service.lock` en la carpeta de datos (pid + latido cada 5 s; se pisa si el pid murió o hace 20 s
  que no late).
- **Frenar de verdad:** `service.stop` en la misma carpeta. El supervisor lo ve, le pide al servicio que cierre (mensaje
  `stop`, 10 s de gracia y después lo fuerza) y termina sin volver a levantarlo. Lo usan `stopBackend()` (el actualizador, antes de
  correr el instalador), `build/installer.nsh` (instalador y desinstalador: pide frenar, espera hasta 10 s y recién
  entonces cierra "LP Cine Vault 2.0.exe", **nunca** "LP Media Center.exe") y `npm run service:stop`.
- **Registro:** `%USERPROFILE%\.lp-cine-vault-2\service.log`, lo escribe solo el supervisor (el servicio le manda las líneas por
  el canal), con tope de 512 KB (pasa a `service.log.1` y empieza otro) y sin claves (`redact` en `service-log.js`).
- **Módulos (`backend/service-modules.js`):** cada uno es `{ name, start(context), stop(), critical? }`; se arrancan en orden y
  se frenan al revés (8 s de tope cada uno). Un módulo que falla no tira a los demás y queda en estado `failed` con su error.
  `critical: true` (solo `http`) hace que el servicio termine si ese módulo falla, para que el supervisor lo reintente.
  **Dónde se enchufa uno nuevo:** en `createModules` de `backend/service.js`. Hoy hay cinco: `http` (crítico), `bot`, `orders`, `care` y `remote` (no críticos).
- **`GET /api/service`:** `{ version, startedAt, pid, memoryBytes, modules: [{ name, state, since, error, critical }] }`.
  Mismas reglas de acceso que `/api/status` (desde la PC sin login; desde la red, con sesión). `version` viene de `LP_VERSION`
  (la pasa la app) o de `ui/build-info.json`; sin eso, `dev`.

## Bot de Telegram (modo simple, dentro del servicio)

Pedir películas y series por Telegram sin Cloudflare ni otro programa. Está en `backend/bot/`, traído de `media-bot` (privado) sin su
historia, solo lo del modo simple: `worker/` (el código del buzón, con `schema.sql`) y `agent/` (lo que habla con Radarr, Sonarr,
qBittorrent y los servicios). Sin dependencias de npm. El instalador, Wrangler, Cloudflare, el puerto local 8790 y la búsqueda de
versiones del bot viejo **no** vinieron.

- **Archivos:** `runtime.js` (`createBotRuntime`: `start()`/`stop()`, todo lo de una corrida vive adentro y `stop()` lo desarma), `control.js`
  (`createBot`: el módulo `{ name: 'bot' }` del servicio y lo que usa la API), `shared-config.js` (lo único que se lee de la otra
  configuración), `agent/simple.js` (el lector de Telegram, long polling), `worker/src/tmdb.js` (cómo se llama a TMDB: clave v3 o token v4).
- **Configuración propia:** `<datos>\bot.json` = `{ enabled, telegramToken, tmdbKey, mailboxKey, people: [{ id, name }], library?, botName? }`,
  escrito de forma atómica. Más `bot.db` (SQLite, pedidos y chats) y `bot-state.json`. La `mailboxKey` se genera acá, al azar. El token
  y las claves nunca salen en una respuesta ni en el registro (`redactor` en `runtime.js` tapa claves, tokens, direcciones y números largos).
- **Lo que NUNCA se hace:** leer o escribir el token, las personas, el modo o la `mailboxKey` de `.cine-vault\config.json` (ahí corre el bot
  real: dos programas sobre el mismo bot se pisarían); abrir un puerto (el buzón vive en memoria, nada escucha); llamar a
  `setWebhook`/`deleteWebhook` (un bot con webhook ya tiene un buzón: se rechaza y se pide crear otro con @BotFather).
- **Detener:** `stop()` aborta el long polling en curso (dura hasta 50 s, más que los 8 s de tope de `stopAll`), limpia todos los
  intervalos, espera con un límite a las pasadas en curso y cierra la base. Se puede reiniciar varias veces en el mismo proceso sin
  duplicar lectores (cambiar el token o apagar y prender lo hace). Lo ya atendido se recuerda en la base (`telegram_offset`, por bot)
  para no repetir mensajes después de un reinicio.
- **Sin configurar o apagado:** el módulo queda en reposo (sin error, sin llamadas). Si falla al arrancar, queda `failed` en `/api/service`
  y el HTTP sigue.
- **Personas:** una lista vacía no permite a nadie. Quien no está permitido no recibe respuesta; el servicio recuerda **solo en memoria**
  a la última persona que le escribió en privado (el candidato) durante 10 minutos, para que la usuaria la autorice desde la app.
- **Telegram 409** (otra PC o programa lee el mismo bot): no se insiste (espera 10, 20, 40, 80 s y 2 min entre intentos), se informa en
  `state: 'other-pc'` y, si dura más de 2 minutos, se avisa una vez a las personas permitidas.
- **El resto de la app y el buzón:** si el bot incluido está prendido, `createMailboxReader` y `createRequestRemover` (`backend/server.js`)
  usan su buzón en memoria (`inProcess`); si no, se comportan como antes, con la dirección y clave de `.cine-vault\config.json`. Si está
  prendido pero no arrancó, no muestran nada (nunca los pedidos del otro bot). Solo se usa `/api/waiting` y las cancelaciones, nunca
  `/api/pending`. El `/status` del bot muestra la versión de la app (`LP_VERSION`).
- **API** (la pantalla de Telegram la usa): `GET /api/bot` (como `/api/status`: desde la red con sesión; los ids de las
  personas solo desde la propia PC) y, **solo desde la app de la PC** (mismo `Origin` que `/api/setup`): `POST /api/bot/check`,
  `/save`, `/enable`, `/disable`, `GET /api/bot/candidate`, `POST /api/bot/people` y `/api/bot/people/<id>/remove`. Errores en español
  con un `code`. Los cambios se aplican sin reiniciar el servicio.
- **Probar:** `test/bot/` con Telegram, TMDB, Radarr, Sonarr y qBittorrent simulados (`fakes.js`); nada toca la red ni los programas reales,
  y `privacy.test.js` frena IP reales, nombres, tokens y cualquier llamada a webhooks. En esta PC corre el bot real: **nunca** probar a mano
  con un token de verdad ni con el `.cine-vault` real; usar `LP_CINE_VAULT_DATA`, `LP_CINE_VAULT_PORT`, `LP_CINE_VAULT_HOST` y `USERPROFILE`
  temporales.
- **`node:sqlite`:** está en el Node del Electron de `package.json` (Electron 45 trae Node 24). `schema.sql` queda desempaquetado con el resto
  de `backend/` (`asarUnpack`) y se lee desde `app.asar.unpacked`.
- **Pantalla:** Ajustes → Telegram (PC: completo; celular: solo el estado) y la tarjeta "Bot de Telegram" de Ajustes avanzados, que usa este bot cuando está prendido.

## Interfaz (`ui/`)

Pantallas: **Inicio**, **Pedir**, **Pedidos**, **Fuentes** y **Ajustes** (menú lateral en la PC, barra de abajo en el celular o en ventanas de menos de 860 px),
más **Ajustes avanzados** (solo PC, `#avanzados`, se entra desde Ajustes). Todo en español.

- **Sin paso de armado:** scripts clásicos que comparten globales, cargados en este orden desde `index.html`: `dom`, `protocol`, `qr`,
  `logic`, `remote-logic`, `pair-logic`, `conn`, `remote`, `state`, `actions`, `gates`, `update`, `tools`, `view-home`, `view-pedir`, `view-orders`, `view-sources`, `view-settings`, `view-advanced`, `pair-requests`, `main`.
  Un nombre global repetido entre archivos rompe todo el script (`Identifier ... has already been declared`): al agregar uno, buscarlo.
- **`logic.js`:** las reglas puras, sin DOM ni red, y lo único que prueban los tests de la interfaz (`test/ui.test.js`, `test/ui-logic.test.js`
  y `test/features.test.js` lo cargan como texto). El semáforo de Inicio es `homeStatus` (verde "Todo anda", amarillo con el problema y
  "Solucionar", rojo "El servidor no responde", gris "Todo frenado"). `protocol.js` y `qr.js` también son puros.
- **Sin parpadeo:** cada pantalla se arma una vez y después solo se cambian textos y atributos (`setText`, `setAttr`, `setHidden`, `setVar`)
  y las listas se reconcilian por clave (`syncList`). Los diálogos son `<dialog>` nativos. Los datos de afuera entran siempre por
  `textContent`: nunca `innerHTML`. Un test lo vigila.
- **CSP sin código ni estilos en la página:** `script-src 'self'`, `style-src 'self'`. Lo dinámico usa variables de CSS por CSSOM (`--pct`).
  Funciona igual con `app://` (Electron, `serveUi` en `electron/main.cjs`) y con Capacitor (`webDir: ui`).
- **Consulta (`main.js`):** cada 15 s y al volver a la pestaña lee `/api/status`, `/api/bot`, `/api/service`, `/api/control` (solo PC) y
  `/api/library` (cada minuto) y `/api/orders`. Fuentes suma `/api/sources`, solo estando en esa pantalla. Ajustes suma `/api/server-info` y los dispositivos. Con el servicio caído, la PC ofrece "Solucionar"
  (`lp:start-service`, solo app instalada) y el celular vuelve a buscar la PC.
- **Primer uso:** sin elección guardada, el asistente de programas; sin administrador, crearlo. Solo en la PC.
- **Vista previa (`npm run preview`, `scripts/preview.mjs`):** sirve `ui/` y un servicio **simulado** en `127.0.0.1:8899`, con datos
  inventados y sin tocar nada real. Escenarios: `?scenario=ok|problem|down|stopped|firstrun|searchdown|sourcesdown|nosources|pair|pairrequest`, y `&mobile=1` para el celular. `pairrequest` deja un pedido de vinculación esperando (diálogo de la PC; no vence en media hora); `pair&mobile=1` muestra la pantalla de vincular del celular y la PC simulada permite el pedido sola a los 8 segundos. El intercambio de claves y el código de 6 dígitos de la vista previa son los reales. Abrir el index con
  `?scenario` reinicia el estado. Contraseña de administrador de prueba: `demo1234`. Frenar y prender cambia datos en memoria.
  `.claude/launch.json` la declara como "preview". `scripts/` no entra al instalador.

## Vincular el celular con la PC

**Vincular alcanza:** el celular no pide usuario ni contraseña después. La contraseña de administrador sigue pidiéndose por acción (borrar los archivos de
un pedido, ver claves, quitar un dispositivo, etc.), sin cambios. Dos caminos, los dos terminan igual (mismo formato en `auth.json` y en el
almacenamiento del celular, `lp-cine-vault-2:celular`: `{ deviceId, secret, token, lastIp, tailscaleIp, subnets, name }`):

1. **QR o código** (`/api/pair/start` y `/finish`, el código de 12 letras de un solo uso que crea la PC): `pairFinish` devuelve ahora también `token`
   (sesión de 30 días, igual que `login`) y el celular entra directo.
2. **Pedir permiso** (red local, sin código previo), en `backend/pair-requests.js` (`createPairRequests`, con `auth` inyectado) y, del lado del
   celular, `ui/pair-logic.js` (WebCrypto). El HTTP de la red local no va cifrado, así que:
   - `GET /api/pair/hello` (sin sesión) -> `{ app: 'lp-cine-vault-2', v: 1, accepting }` y nada más (ni nombre, ni usuario, ni versión).
   - **Compromiso previo (3 mensajes):** sin él, quien esté en el medio de la red podría probar claves hasta que los códigos de los dos lados
     coincidan (un millón de intentos son segundos). Por eso:
     1. `POST /api/pair/request { name, commit }`, con `commit` = SHA-256 de la clave pública raw del celular, en base64url (43 letras). La PC
        guarda el commit, genera su par ECDH P-256 y responde `{ requestId, pub }` (clave pública de la PC). El pedido **todavía no se ve** en la PC.
     2. `POST /api/pair/request/<id>/reveal { pub }`: `pub` = clave pública del celular (raw de 65 bytes en base64url, o JWK; se valida que el punto esté
        en la curva). La PC comprueba `SHA-256(pub) === commit` en tiempo constante; con otra clave el pedido se tira (403 `bad-reveal`). Recién ahí
        calcula el secreto y el **código de 6 dígitos** = primeros 4 bytes (big-endian) del SHA-256 de `'lpcv2-pair-code' + pubCelular + pubPC`, módulo
        1.000.000, y el pedido pasa a verse en la app de la PC. La PC **no** manda el código por la red. Un pedido que no revela en 20 s se tira sin
        mostrarse (y mientras tanto ocupa lugar en los límites). El celular muestra "Fijate que la PC muestre 123 456".
     3. Lo demás sigue igual: `status` con prueba HMAC, `allow`/`deny` y resultado cifrado.
   - Claves: secreto ECDH -> HKDF-SHA256 (sal `lpcv2-pair-salt`, info `lpcv2-pair|proof` y `lpcv2-pair|seal`).
   - `POST /api/pair/request/<id>/status { proof }` cada 2 s, con `proof` = HMAC-SHA256 hex de `status|<id>` con la clave `proof`. Sin la prueba
     correcta: 403 (y a las 5 equivocadas el pedido se tira). Pendiente: `{ status: 'pending' }`. Permitido: `{ status: 'approved', iv, c }`, con
     `c` = AES-256-GCM (clave `seal`, AAD `lpcv2-pair|<id>`) de `{ deviceId, secret, token }`. El dispositivo se da de alta (`auth.enroll`) recién
     cuando el celular retira el resultado, y el resultado se puede volver a pedir durante 1 minuto (quien escuche la red solo ve texto cifrado y no puede
     "gastarlo"). Rechazado y vencido son lo mismo desde afuera: 404 `expired`.
   - **Solo la app de la PC** (loopback + el mismo `Origin` que `/api/setup`): `GET /api/pair/requests` (`{ requests: [{ id, name, code, expiresAt }] }`) y
     `POST /api/pair/requests/<id>/allow|deny`. Nunca se aprueba solo; cerrar el diálogo cuenta como Rechazar.
   - **Límites:** 3 pendientes; cada pedido vence a los 2 minutos; 1 pendiente por IP y 5 pedidos por IP cada 10 minutos (429 `busy|too-many|full`).
     Cuentan los pedidos comprometidos que todavía no revelaron. Solo desde direcciones privadas o de Tailscale (el filtro de siempre de `createApp`) y nunca por el relevo (que atiende cinco operaciones de
     pedidos). Nombres con `cleanDeviceName`. El registro solo dice `pedido de vinculación: creado|permitido|rechazado|vencido`.
   - **PC:** `ui/pair-requests.js` consulta cada 2 s mientras haya pedidos (si no, vale la consulta de 15 s de `main.js`) y muestra el diálogo con
     Permitir y Rechazar. Con la ventana oculta en la bandeja, `electron/pair-notify.cjs` (proceso principal, cada 4 s y solo con la ventana
     oculta) muestra un aviso de Windows (sin el código) y, al tocarlo, abre la app en ese diálogo (`lp:pair-request`). Nunca abre la ventana por
     su cuenta.

**Sesión que no se vence:** si la de 30 días venció (o falta), el celular pide otra con desafío y respuesta, sin contraseña: `POST /api/session/challenge
{ deviceId }` -> `{ challenge }` (de un solo uso, 1 minuto) y `POST /api/session/renew { deviceId, challenge, proof }` con `proof` = HMAC de
`session|<challenge>` con el secreto del dispositivo (el secreto nunca viaja) -> `{ token }`. 5 fallos por dispositivo frenan 1 minuto. Dispositivo
quitado en la PC: 403 `unknown-device` y ninguna sesión vale, como antes. Se guardan hasta 5 sesiones por dispositivo. `apiRequest` (`ui/conn.js`)
renueva sola ante un 401 y repite el pedido una vez; si la PC ya no lo reconoce, el celular olvida la PC y muestra "Vincular con la PC". La pantalla
de usuario y contraseña (`showLogin`) quedó solo para una PC vieja que no tiene la ruta (404). Cambiar la contraseña de administrador sigue cerrando las
sesiones, pero los celulares vinculados las renuevan solos: para cortar a uno hay que quitarlo de la lista.

**Pantallas:** celular, "Vincular con la PC" con "Escanear el QR de la PC" (o escribir el código) y "Pedir permiso a la PC" (busca PCs en la subred con
`hello`, las muestra y espera la respuesta). PC, Ajustes -> "Contraseña y acceso" explica los dos caminos. **Tests:** `test/pair-request.test.js` (celular real
contra PC real) y `test/pair-notify.test.js`.

## Pedir y Pedidos (etapa 2)

Buscar y pedir desde la app, en la PC y en el celular, sin clave de TMDB ni Seerr: la búsqueda la hacen Radarr (`/movie/lookup`) y Sonarr
(`/series/lookup`). Código en `backend/orders-search.js` (búsqueda y perfiles, solo lectura), `backend/orders.js` (pedidos) y
`backend/orders-merge.js` (el listado unificado, función pura). Todo recibe sus dependencias, así que los tests (`test/orders-*.test.js`,
con `test/orders-fakes.js`) usan un Radarr y un Sonarr simulados y carpetas temporales.

- **`GET /api/search?q=&type=all|movie|tv`** (como `/api/status`: la PC sin sesión, el celular con sesión). `q` de 2 a 100 letras. Caché de 60 s y
  búsquedas iguales a la vez comparten una sola consulta. Si Radarr o Sonarr fallan, devuelve lo del otro y `warnings: [{ source, code:
  'down'|'error'|'off', message }]`; si fallan los dos, 502. Cada resultado: `type, id` (tmdbId o tvdbId), `title, year, overview, runtime, seasons
  [{ number, episodes }], poster, status` (`available`, `library` "Ya está en Jellyfin" u `ordered` "Ya pedida: pendiente/bajando") y, en series
  que ya están, `missingSeasons`. Como mucho 20, intercalados. `poster` solo es `https` de `image.tmdb.org` o `artworks.thetvdb.com` (`safePoster`);
  la CSP de `ui/index.html` permite esos dos sitios en `img-src` y nada más.
- **`GET /api/order-profiles`**: `{ movie, tv: { profiles: [{ key, name, hint }], default }, warnings }`. "1080 Latino" (el predeterminado) solo si
  existe ese perfil en el programa, con la etiqueta `sin-subs`; "1080 Subtitulado" usa el perfil de ese nombre o, si no, el de siempre sin etiqueta
  (para Bazarr); "1080 Cualquiera" el de siempre con `sin-subs`; "4K Latino" y "4K Subtitulado" solo si existen. **Nunca crea ni cambia un perfil**
  ni toca su `minFormatScore`. Lo elegido la última vez se recuerda en cada dispositivo (`localStorage`).
- **`POST /api/orders`** `{ type, id, profile, seasons? }` (Origin de la app; el celular con sesión; sin contraseña de administrador). El título, año y
  póster salen de la búsqueda que hizo el servidor (`search.known`, o su propia consulta), **nunca** del cliente. Se guarda primero en
  `<datos>\orders.json` (atómico) con quién lo pidió (`app` o `celular`), perfil y fecha, y después se manda **con el mismo código que el bot**:
  `processRequest` de `bot/agent/core.js` y `processSeriesRequest` de `series.js` (mismas carpetas, `minimumAvailability`, `addOptions`, etiquetas y
  temporadas; se les agregó solo `request.profileName` y que las temporadas puedan ser una lista, sin cambiar lo que hace el bot). Respuestas: 201 mandado,
  202 en espera, 200 `duplicate: true`, 422 rechazado (queda "Con problema" con el motivo), 409 si ya está en Jellyfin o ya pedido, 503 si no se puede
  consultar. Idempotente (dos pedidos iguales, incluso a la vez, no duplican); lo que ya está en Radarr o Sonarr no se toca, salvo las temporadas que
  le faltan a una serie. Todas las escrituras pasan por `guardRadarr` y `guardSonarr`: no hay forma de llegar a un perfil, mover, renombrar o borrar.
- **Espera y reintento:** si Radarr o Sonarr están apagados, o qBittorrent (como el bot), o todo está frenado con "Frenar todo" (`control.json`), el pedido
  queda `waiting` y el módulo `orders` del servicio (`{ name: 'orders', critical: false }`, en `createModules` de `backend/service.js`) lo reintenta con
  espera creciente 15 s, 30 s, 1, 2, 4, 8 y 10 min (frenado a propósito: cada 30 s sin llamar a nadie), también tras reiniciar (relee el archivo al arrancar).
- **`GET /api/orders`**: un solo listado sin duplicados (app, celular, Telegram del bot incluido, buzón, Seerr y lo agregado en Radarr o Sonarr) con
  `group` (`pend`, `down`, `ready`, `bad`), `state`, `note`, `progress`, `profile`, `requestedBy` (`app|celular|telegram|seerr`), `createdAt`, y lo que se
  puede hacer (`localId`, `cancelId`, `deleteId`, `searchRef`, `canChangeProfile`, `reorderRef`, `importItem`). La regla de fusión y de estado es
  `mergeOrders` (`orders-merge.js`, con tests): el estado sale de la cola, de los archivos y del pedido; las series dicen "Bajando 3 de 10 capítulos";
  "Pendiente" dice "Todavía no está en tus fuentes. Se baja sola cuando aparezca." (sin inventar frecuencias). La interfaz (`buildUnifiedRows`) solo
  lo dibuja; si el servicio es viejo y no lo tiene, arma las filas como antes (`buildOrderRows`).
- **Con problema → "Ver opciones"** (`openOrderOptions` en `ui/actions.js`; `orderOptionsFor` decide qué se ofrece):
  `POST /api/orders/search-again` `{ type, tmdbId|tvdbId }` (comando de búsqueda de Radarr o Sonarr; 429 si se repite antes de 10 minutos);
  `POST /api/orders/<id>/profile` `{ profile }` (cambia `qualityProfileId` y la etiqueta, solo de un pedido hecho desde la app que **agregó** el título y
  todavía sin archivos, y busca de nuevo); importar a mano (solo la PC, ya existía); cancelar.
- **Cancelar y borrar:** un pedido en espera de la app se cancela con `POST /api/orders/<id>/cancel`, sin contraseña, desde la PC o el celular (no hay
  archivos que borrar). Lo que ya está en Radarr o Sonarr sigue por `/api/requests/<id>/plan` y `/delete` con la contraseña de administrador, y
  `createRequestRemover` reconoce `app-<id del pedido>` **sin aflojar nada**: solo si el pedido agregó el título él mismo (`addedByUs`), con la
  comprobación estricta de siempre (monitoreado, carpeta de pedidos exacta, código de confirmación). Si el título ya estaba en la biblioteca, nunca
  pasa a ser borrable.
- **Función "Pedir"** (`order` en `FUNCTIONS`, necesita Radarr o Sonarr): encendida salvo que se apague, también para quien ya eligió antes (lo que no
  está guardado cuenta como elegido). Apagada: las rutas dan 403 y la entrada del menú desaparece.
- **Registro:** los mensajes del módulo no llevan títulos ni claves.
- **Pantalla** (`ui/view-pedir.js`): menú entre Inicio y Pedidos; buscador con Enter y botón, filtros Todo/Películas/Series, grilla de pósters (lista en el
  celular, con el detalle como hoja de abajo), "Cómo la querés", temporadas en series (todas menos especiales) y "Pedir en <perfil>". Una búsqueda vieja no
  pisa a la última (`pedir.seq`); doble toque no pide dos veces. Estados de vacío, cargando, sin resultados, programa apagado (con "Prender" si `control`
  está permitido) y error. Después de pedir, aviso con enlace a Pedidos y el resultado cambia de estado. En la vista previa (`npm run preview`),
  `?scenario=searchdown` apaga Radarr y Sonarr; los títulos de ejemplo 902 (queda en espera) y 903 (rechazo) muestran esos caminos.

## Fuentes (etapa 3)

Ver, probar, pausar, quitar y agregar las fuentes (indexadores) de Prowlarr sin abrir Prowlarr, en la PC y en el celular. **Ella elige:** la
app no recomienda, no preselecciona ni ordena por popularidad (el catálogo sale en orden alfabético) y no trae nombres de fuentes reales
en el código, los tests ni la vista previa (los de ejemplo son inventados: "Fuente de ejemplo A"). Código en `backend/sources.js`
(`createSources`, con `prowlarr` inyectado; la clave de Prowlarr solo va en la cabecera) y `ui/view-sources.js`; tests `test/sources*.test.js`
(con `test/sources-fakes.js`, un Prowlarr simulado) y `test/ui-sources-logic.test.js`.

- **Lista blanca (`guardProwlarr`):** las únicas escrituras posibles son `POST /indexer`, `POST /indexer/test`, `PUT /indexer/<n>?forceSave=true`
  y `DELETE /indexer/<n>`; lo demás lanza sin llamar a nadie. Las lecturas también están enumeradas. **Nunca** probar contra el Prowlarr real
  con otra cosa que GET.
- **Rutas** (la lectura como `/api/status`; lo que cambia necesita el `Origin` de la app, y el celular, sesión): `GET /api/sources`
  (`{ sources: [{ id, name, state: ok|failing|paused, since, retryAt, grabsWeek, lastTest }], warnings }`; avisa si Prowlarr no está conectado con
  Radarr o Sonarr; "probada hace…" sale de un registro en memoria), `GET /api/sources/catalog?q=&kind=all|open|account&offset=` (resumido y
  cacheado 1 hora, 30 por página con `total`; solo torrent con categorías de películas o series, sin los genéricos Torznab, Newznab,
  TorrentRssIndexer y TorrentPotato), `POST /api/sources` `{ key, fields? }` y `POST /api/sources/<id>/test|pause|resume|remove` (el cliente
  solo manda el id; pausar cambia solo `enable`).
- **Agregar:** el servidor busca la definición **fresca** en `/indexer/schema` y solo acepta como `fields` los datos de cuenta de esa entrada
  (strings de hasta 4000 letras; nunca `baseUrl` ni otro campo). Crea con `enable: true`, el primer perfil de aplicaciones y prioridad 25.
  Ya agregada es 409; dos iguales a la vez crean una sola. Si Prowlarr no la prueba bien, 422 `test-failed` con un texto fijo en español (sin
  credenciales ni direcciones). Probar y agregar esperan hasta 60 s; si se corta por tiempo, antes de decir que falló se relee `/indexer`.
  Las que piden captcha no se agregan desde la app (se explica que es desde Prowlarr, en Ajustes avanzados).
- **Las fuentes que piden cuenta se agregan solo desde la PC** (403 `pc-only` desde la red, aunque los campos vengan vacíos): el celular habla por
  HTTP y esa contraseña viajaría sin cifrar. Se comprueba en el servidor.
- **Función `sources`** (necesita Prowlarr): encendida salvo que se apague, igual que `order`, **sin depender de `control`**. Apagada: 403
  `feature-off` y no hay menú. Prowlarr apagado o "todo frenado": 503 `down`. Las respuestas nunca incluyen valores de campos ni claves, y el
  registro no lleva nombres de fuentes.
- **Pantalla:** menú entre Pedidos y Ajustes (`#fuentes`). PC: dos columnas ("Tus fuentes" con luz verde, amarilla o gris, Probar, Pausar o Reanudar y
  Quitar con confirmación; "Agregar una fuente" con buscador, filtros y "Ver más"). Celular: lista con menú por fuente y el catálogo detrás de un
  botón. El formulario se arma al abrirlo y se saca del DOM al terminar o cancelar: las contraseñas no pasan por el estado ni por `localStorage`, y el
  refresco de 15 s no lo cierra ni le saca el foco. En la vista previa, la fuente "que falla al agregarla", la "con cuenta" y la "con captcha".

## Centro de control y datos para las pantallas

Todo lo hace `backend/control.js` y `backend/server-info.js`; los dos reciben sus dependencias (`act`, `run`, `readKey`, etc.), así que los tests
los prueban con programas simulados. **Nunca** correr `stop-all` ni `start-all` contra el servidor real para probar.

- `GET /api/control` (solo desde la PC): `{ ram, keys, allStopped, stoppedAt, stoppedIds }`. La memoria sale de una sola consulta de procesos
  (cacheada 5 s). `keys` son los programas de los que se puede ver la clave.
- `POST /api/control/stop-all` y `/start-all` (solo PC, con `Origin`): frenan en este orden `bot, seerr, bazarr, prowlarr, radarr, sonarr,
  qbittorrent, jellyfin`, respetando lo que la usuaria eligió usar; no tocan Tailscale ni el servicio. Siguen si uno falla y lo informan.
  `start-all` solo levanta lo que `stop-all` frenó (`control.json` en la carpeta de datos); sin eso, 409 `nothing-stopped`. Un programa que se
  frena a propósito no cuenta como problema en Inicio.
- `POST /api/parts/<id>/key` (solo PC, con `Origin` y contraseña de administrador): la clave de API de Radarr, Sonarr, Prowlarr o Bazarr. No va
  a ningún registro. La interfaz la muestra una vez y no la guarda.
- `GET /api/server-info` (como `/api/status`): perfiles de calidad, topes de tamaño, carpetas y subtítulos tal como los usa el servidor, de
  solo lectura. Los perfiles que vienen elegidos son el id 7 de Radarr y "1080 and up" de Sonarr.
- `/api/service` ahora muestra el bot incluido como `failed` si no pudo arrancar (antes decía que andaba).

## Actualizaciones (implementadas igual que en lp-media-center)

Repo `mmunozpatino/lp-cine-vault-2.0`. Todo lo decide la parte nativa, nunca la interfaz; ni la última versión ni `version.json`
usan la API de GitHub (60 consultas por hora por IP). `electron/updater.cjs` (Windows) y `AppUpdater.java` (Android) leen la
redirección de `releases/latest`, bajan `version.json` y comprueban tamaño y SHA-256. En Windows, "Actualizar ahora" frena antes
el servicio (`stopBackend`) y corre el instalador con `--updated /S --force-run`, que lo vuelve a abrir.

- **Workflow** (`.github/workflows/version.yml`): push a `main` -> tests -> APK firmado y instalador -> release `v0.1.<corrida>`
  con `LP-Cine-Vault-2.apk`, `LP-Cine-Vault-2-Setup.exe` y `version.json`. **Sin los secretos `ANDROID_KEYSTORE_BASE64` y
  `ANDROID_KEYSTORE_PASSWORD` falla en el primer paso**, antes de compilar y de publicar (nunca sale un APK sin firmar o de
  depuración). Las acciones y los commits de GitHub Actions son los mismos que en la referencia.
- **Sin ninguna release todavía:** no es un error. La redirección va a la lista de versiones (o da 404): la parte nativa
  devuelve "sin versión", la interfaz dice "Ya tenés la última versión" y no muestra nada molesto.
- **Changelog:** `scripts/changelog.mjs` anda sin tag anterior (la primera versión lleva todos los commits).
- **Primera versión:** se usa la misma clave de firma que las otras apps LP (`~/.lp-media-center-firma`); la usuaria carga los dos secretos
  desde la web de GitHub antes del primer push.

## Convivencia con la app anterior

`lp-media-center` sigue instalada en el servidor real hasta la mudanza (etapa 7). Para no pisarla, esta app usa otro
identificador (`ar.lp.cinevault2`), otra carpeta y otro puerto que el 8787. La app anterior no se actualiza sola a esta:
la primera vez se instala a mano.

## Instalador único: el motor (`backend/setup/`)

El motor del asistente de instalación (etapa 4). Corre con `node backend/setup/cli.js <comando>` (Electron lo lanza con
`ELECTRON_RUN_AS_NODE=1`), un comando por vez: `inspect`, `check-folders`, `check-telegram`, `install`, `adopt`,
`uninstall-plan` y `uninstall`. El pedido llega como UN JSON por stdin (claves y contraseñas solo viajan ahí) y la salida son
líneas JSON: pasos, `{"type":"admin"}` justo antes del aviso de Windows y una única línea `result` al final. Código de salida
0 si salió bien, 1 si no. El contrato está en `diseno-cine-vault/contrato-instalador.md`. Solo Windows, sin dependencias.

- **Todo lo que toca la PC entra por un solo objeto `deps`** (`deps.js` lo arma de verdad; `test/setup-fakes.js` da los falsos).
  Los tests nunca instalan, paran ni borran nada real.
- **Programas** (`programs.js`, `recipes.js`): Jellyfin, Radarr, Sonarr, Prowlarr, qBittorrent y Bazarr; Tailscale solo con
  `tailscale: true`. Sin Seerr ni Git. Descarga directa oficial con versión, URL, tamaño y SHA-256 fijos (se verifica al bajar y
  otra vez dentro del script con administrador), 3 intentos, instaladores silenciosos. Para actualizar uno se cambian
  versión, URL, tamaño y hash juntos. Un programa que ya estaba en la PC nunca se toca ni entra en `installedByUs`.
- **Un solo script con administrador** (`elevated.js`): instala, deja los servicios en Automático y prendidos, estrecha las
  reglas de firewall de los instaladores a la red local, da permisos a las cuentas de servicio solo en las carpetas pedidas y
  abre 8797 y 8096 solo a `LocalSubnet` (más `100.64.0.0/10` con Tailscale), con reglas `LP Cine Vault 2.0 - …`. Solo rutas
  literales, nunca `%APPDATA%`. Si se rechaza el aviso: error `admin-denied`, se puede reintentar.
- **Repetible:** `setup.json` (`state`, `mode`, `installedByUs`, `folders`, `ports`) se guarda ANTES de instalar. En una corrida
  instalada por el motor `mode` es `install`; `adopt` escribe `existing`. Lo bajado y verificado no se baja de nuevo.
- **Cuentas:** Jellyfin y la app con el usuario y la clave elegidos; Radarr, Sonarr, Prowlarr, Bazarr y qBittorrent con datos al
  azar en `<datos>\programs.json` (solo ese usuario de Windows, `icacls`). Los programas escuchan solo en 127.0.0.1.
- **Conectar** (`connect.js`): carpetas raíz, cliente qBittorrent, nombres para Jellyfin, `fullSync` de Prowlarr, Bazarr y las
  bibliotecas de Jellyfin. **Nunca agrega indexadores** y nunca mueve, renombra ni borra nada de las carpetas elegidas (solo crea
  las que faltan).
- **Calidad** (`quality.js`): "1080 and up", "1080 Latino" (formato "Audio latino", `minFormatScore` 1000: se sube, **nunca se
  baja**), "1080 Subtitulado", "1080 Cualquiera"; tope de 15 GB por película y 4 GB por capítulo de 45 minutos. Los perfiles 4K
  no se crean todavía: la app los ofrecería apenas existan.
- **Desinstalar** (`uninstall.js`): solo lo de `installedByUs`, aunque el pedido diga otra cosa. Si algo a borrar es, contiene
  o está dentro de películas, series o descargas, o es un disco entero, no corre nada. Sin seguir enlaces ni junctions. Con
  `wipeSettings` borra la configuración de esos programas y `<datos>`. Después mira la PC de nuevo y no se fía del script.
  Las funciones de PowerShell llevan nombres largos (`Invoke-ServerUninstaller`, nunca `Uninstall`).
- **Lo que lee la app de un servidor armado por el motor** (`backend/own-config.js`): `setup.json` (carpetas y puertos) y
  `programs.json` (clave de qBittorrent) pasan por delante de `.cine-vault\config.json`, pero solo con `state: done` y
  `mode: install`. Con `adopt` o sin `setup.json` todo sigue como antes (`F:\Movies\_inbox`, `F:\Series`).
- **Tests:** `test/setup-*.test.js`. La prueba real (instalar de verdad) solo se hace en Windows Sandbox u otra PC, nunca acá.

## Instalador único: pantallas y NSIS

Un solo `LP-Cine-Vault-2-Setup.exe` (NSIS, de un clic, por usuario, sin elegir carpeta): instala, abre la app y la app muestra el
asistente. Contrato con el motor: `diseno-cine-vault/contrato-instalador.md`. Las pantallas no instalan nada: hablan con el motor.

- **Cuándo abre el asistente** (`needsSetup`, `electron/launch.cjs`, puro y con tests): `setup.json` con `state: done` no; `setup.json`
  con otro estado sí (se retoma); sin `setup.json`, no si `auth.json` y `features.json` ya están configurados (app de antes del
  asistente); `--updated` (lo pone el instalador al actualizar) nunca; sin instalar (desarrollo) no, salvo `--setup`. Con `--hidden`
  (inicio de Windows) y el asistente pendiente la app sale sin mostrar nada ni arrancar el servicio. Mientras está pendiente no hay
  servicio ni inicio con Windows ni bandeja; al terminar (`finish`) arranca todo y abre el panel en `#fuentes` ("Abrir y elegir
  fuentes") o queda en la bandeja ("Cerrar").
- **Archivos:** `electron/launch.cjs` (argumentos, `needsSetup`, lector de líneas del motor, reglas de usuario y contraseña),
  `electron/engine.cjs` (`runEngine`: `spawn` del mismo `.exe` con `ELECTRON_RUN_AS_NODE=1`, JSON por stdin, líneas por stdout, un
  resultado siempre, aunque el motor se caiga; `runHeadless`), `electron/setup.cjs` (las dos ventanas y sus IPC),
  `electron/setup-preload.cjs` (`window.lpSetup`, mínimo), `ui/setup/` (`index.html`, `uninstall.html`, `logic.js` puro, `view.js`,
  `screens.js`, `main.js`, `uninstall.js`, `setup.css`; servidos por `app://lp-cine-vault-2/setup/`, misma CSP estricta, sin
  `innerHTML`, scripts clásicos).
- **Seguridad de los IPC:** cada pedido se acepta solo si sale de la página `/setup/` de la ventana que lo abrió (se comprueba
  `senderFrame.url` y el id de la ventana). El asistente solo corre `inspect`, `check-folders`, `check-telegram`, `install`, `adopt`; la
  ventana de desinstalar solo `uninstall-plan` y `uninstall`. Pedidos de hasta 64 KB. Las contraseñas y el token viven solo en las casillas
  (las pantallas quedan armadas, así Reintentar las vuelve a leer) y en el JSON a stdin: nunca en argumentos, archivos ni registro.
  La carpeta se elige con `dialog.showOpenDialog`. "Copiar el detalle" usa el portapapeles de la app.
- **Asistente:** 800 x 600 (mínimo igual), siete pasos del diseño, con scroll si no entra. Contraseña lleva el usuario (por defecto
  `admin`, sirve también para Jellyfin en la tele). Bienvenida: avisos (`blockers` frenan "Empezar"), `existing` ofrece "Usar el
  servidor que ya está" (solo usuario y contraseña, comando `adopt`), `partial` explica que se usa lo que ya está, `appControl` avisa sin frenar (Control inteligente de aplicaciones; bloquea también el instalador sin firma), `resume` dice
  "Retomar". La X pregunta si falta terminar; con la instalación andando, "Cortar" mata el motor (todo es repetible). El aviso `admin`
  del motor muestra "Windows te va a pedir permiso". Errores: título y texto del motor, "Qué hacer" según el código, paso marcado,
  Reintentar y Copiar el detalle. Muestra su versión y, en Bienvenida, busca una más nueva (sin internet o sin versiones, no dice nada):
  "Bajar la versión nueva" usa el mismo `installLatest` verificado, pero SIN `--updated` (`installerArgs`), así al reabrir el asistente
  sigue pendiente.
- **`--setup-headless`:** solo con `LP_CINE_VAULT_TEST=1`. Lee `LP_CINE_VAULT_ANSWERS` (`{ mode: "install"|"adopt", folders, user,
  password, telegram: { token }|null, tailscale }`) y escribe en `LP_CINE_VAULT_OUT` las líneas del motor (más una `{"type":"command"}`
  antes de cada comando; nunca el pedido). Sale con 0 o 1. Sin candado de instancia y con carpeta de sesión temporal.
- **Desinstalar:** desde Windows (Aplicaciones) o con "Desinstalar LP Cine Vault 2.0" en Ajustes (`lp:uninstall`: abre
  `Uninstall LP Cine Vault 2.0.exe`, al lado del `.exe`, ruta fija). `build/installer.nsh`, en `customUnInit` y ANTES de frenar nada: si NO
  es `/S` y NO es `--updated`, `ExecWait "LP Cine Vault 2.0.exe --uninstall"`; código distinto de 0 = `Quit` sin haber tocado nada. La
  ventana (`--uninstall`, sin candado de instancia, así abre con la app andando) pregunta: solo la app (el servidor sigue andando) o la
  app y los programas de `uninstall-plan`, con "Borrar también la configuración" apagado; "Tus películas, series y descargas no se
  tocan." siempre a la vista; confirmación final, progreso por programa y resultado. Salida 0 = seguir (también con la X ya terminado
  bien), 1 = cancelar. Después NSIS frena el servicio, cierra "LP Cine Vault 2.0.exe" (nunca "LP Media Center"), borra los archivos, los
  accesos directos y el inicio con Windows. `customCheckAppRunning` evita que el desinstalador interactivo cierre la app antes de la
  ventana. Con `/S`: solo la app, sin datos ni ventana. **Crítico:** electron-builder corre el desinstalador viejo en cada
  actualización (`/S ... --updated`): ahí no aparece nada ni se borra nada (doble guarda; la vigila `test/installer-nsis.test.js`).
- **Instalar:** `customInit` compara `DisplayVersion` del registro con `${VERSION}`: si ya hay una más nueva, pregunta (por defecto
  No) o, con `/S`, sale sin instalar; va antes de frenar el servicio. Un instalador sin `build-info` (versión "desarrollo", 0.1.0)
  funciona igual.
- **Control de versión:** al abrir, cada 6 h y con el botón de Ajustes (versión instalada, "Buscar actualizaciones", última
  comprobación, "Actualizar ahora" con avance, novedades de la última versión, "Ver versiones anteriores en GitHub"). La bandeja
  muestra "Versión x" y "Buscar actualizaciones" (abre Ajustes y hace lo mismo que el botón).
- **Probar sin tocar el servidor:** `npm run preview` sirve `/setup/?scenario=<ok|download-error|admin-denied|existing|partial|resume|
  blocker|appcontrol>` y `/setup/uninstall.html?scenario=<ok|existing|uninstall-fail>` (`&update=1` ofrece una versión nueva) con el motor simulado
  `scripts/fake-engine.mjs` (también sirve como motor de mentira: `LP_CINE_VAULT_TEST=1 LP_CINE_VAULT_ENGINE=<ruta> LP_CINE_VAULT_FAKE=<escenario>
  LP_CINE_VAULT_DATA=<temporal> LP_CINE_VAULT_PORT=<otro> electron . --setup`). **Nunca** correr el instalador ni el desinstalador
  generados, ni la app empaquetada, sin `LP_CINE_VAULT_DATA` temporal: esta PC es el servidor real. Tests: `test/setup-launch.test.js`,
  `test/setup-logic.test.js`, `test/installer-nsis.test.js`.

## Autocuidado (etapa 5): servicio y motor

Contrato: `diseno-cine-vault/contrato-autocuidado.md`. La app vigila los programas, los vuelve a prender si se caen, revisa su conexión y
lo explica en Inicio. Módulo `care` del servicio (`{ name: 'care', critical: false }`, en `createModules`), con todo inyectado, así que
los tests (`test/care*.test.js`, con `test/care-fakes.js`) corren con programas, reloj, temporizadores y archivos simulados.

- **Archivos:** `backend/care-rules.js` (la decisión pura: escalera, gracia, estado público), `backend/care.js` (`createCare`: pasadas,
  `info`, `setEnabled`, `fix`, `module`), `backend/care-repair.js` (revisión de configuración), `backend/care-default.js` (lo cablea a la PC).
- **Apagado por defecto:** solo prende solo con `setup.json` `state: done` y `mode: install`. La elección va en `care.json` de la carpeta de
  datos `{ enabled }` (ausente o roto = el valor por defecto). Apagado no hace ninguna consulta a los programas. El historial (20, el más
  nuevo primero) va en `care-history.json`.
- **Pasada cada 30 s, nunca dos a la vez, un programa por vez:** mira solo los programas cuidados con `createCareProbe` (`server.js`, un
  `probePart` por programa; nunca `collect()` entero). Caído = 2 pasadas seguidas; entonces prende a los 0, 1, 5 y 15 min, queda `gave-up` y
  reintenta una vez por hora; 10 min andando vuelven la cuenta a cero. Gracia de 3 min al arrancar el servicio. "Prendido pero sin
  responder" 5 min (servicio de Windows corriendo, por `sc query`): frena y prende, **solo** Radarr, Sonarr, Prowlarr y Bazarr. qBittorrent y
  Jellyfin solo se fuerzan con "Solucionar".
- **No actúa** sobre lo frenado a propósito (`control.json` `all` o `parts`, que se vuelve a leer justo antes de actuar), lo apagado en las
  funciones, lo no instalado ni lo que tenga una acción o actualización en curso. `busy` (el `Set` del actualizador) y el controlador son
  **uno solo** para las rutas HTTP, el actualizador y el cuidado: los crea `createSharedActions()` (`server.js`) y `service.js` se los pasa
  a `createDefaultServer` y a `createDefaultCare`. El cuidado usa el controlador sin memoria (no `control.act`): lo que hace no queda como
  "frenado a propósito". `control.isBusy()` avisa si "Frenar todo" o "Arrancar todo" corre.
- **`createController` informa `code`:** `permission` (error 5), `already-running` / `already-stopped` (1056 y 1062: los botones siguen
  tratándolos como éxito silencioso, el cuidado no), `not-responding`, `failed`, `busy`, `aborted`. Acepta `signal` para cortar la espera.
- **Rutas:** `GET /api/care` (como `/api/status`), `POST /api/care/enabled` (solo la app de la PC, como `/api/setup`) y `POST /api/care/fix`
  `{ target }` (Origin de la app, el celular con sesión, respeta `control`; 400, 403, 409 `busy` o `stopped`). Una sola acción a la vez
  (dos "Solucionar" juntos: el segundo es 409).
- **Revisar la configuración** (`care-repair.js`): solo con `mode: install` y programas de `installedByUs` que respondan (sin ninguno, espera).
  Usa `applyConnect` y `applyQuality` tal cual (credenciales de `programs.json`, sin Jellyfin, `rotateKey: false` para no rotar la clave de
  qBittorrent). Todo pasa por `createRepairGate`: solo salen las escrituras de su lista blanca (nunca indexadores ni borrados; un PUT de perfil
  no baja `minFormatScore`; carpeta raíz solo la elegida; categorías solo dentro de las descargas). `kept` no es problema y un "ya estaba" no
  es una reparación (`changed` sale de las escrituras que de verdad salieron; `capMovies` y `capEpisodes` ya no escriben si no cambia nada).
  Una falla pasajera no se informa hasta la segunda revisión fallida (reintenta a los 5 min; con problema, cada 30 min; sin problema, cada 6 h
  y cuando cambia la versión de un programa). Los textos y el registro no llevan claves ni títulos.
- **Permisos del instalador** (`backend/setup/elevated.js`, `careLines`; `install.js` pasa `plan.care`): en el único script con
  administrador, para los servicios de `installedByUs` (Jellyfin si quedó como servicio, Radarr, Sonarr, Prowlarr, Bazarr): `sc.exe failure` (reiniciar a 1, 1 y 5 min) y UN
  ACE `(A;;LCRPWPLO;;;<SID>)` agregado a la DACL con `sc sdshow` + `sc sdset` (sin duplicar, sin perder la SACL ni otros ACE, sin permiso de
  cambiar la configuración). El SID de la usuaria se lee ANTES de pedir el permiso y tiene que cumplir `^S-1-5-21-[\d-]+$`; si no, no se
  escribe nada y queda una nota. Si falla un servicio, se informa y la instalación sigue. Solo corre cuando el script con administrador
  corre (instalación nueva, servicio por arreglar o firewall por ajustar).
- **Probar:** nunca contra los programas reales. Los tests de `elevated` corren PowerShell de verdad solo en Windows, con `sc.exe` reemplazado por
  una función de mentira ANTES de ejecutar (el test comprueba que el texto no tenga `sc.exe`).

## Fuera de casa (etapa 6): el relevo y el servicio

Buscar, pedir, ver y cancelar desde el celular fuera de casa, sin Tailscale ni puertos abiertos. Contrato: `diseno-cine-vault/contrato-fuera-de-casa.md`.
La interfaz (Ajustes, celular) es otra parte; acá está el relevo y el módulo de la PC.

```text
celular --HTTPS--> Worker (remote/) -> Durable Object Relay <==WebSocket saliente== módulo `remote` (backend/remote/) -> ordering
```

- **Relevo (`remote/`):** Worker `lp-cine-vault-2-remoto`, ES modules, sin dependencias, con `Relay` (uno por casa, API de hibernación) y `Registry`
  (uno solo, aplica `MAX_HOUSES`, 5 por defecto). `wrangler.toml` usa `[[migrations]] new_sqlite_classes` (la forma clásica; el wrangler nuevo
  acepta también `[exports.<Clase>]` y las dos andan). **Lo publica la usuaria a mano** (`npx wrangler deploy` desde `remote/`, ver su README);
  ningún agente publica, ni corre `wrangler login` o `deploy`. Tests en `remote/test/` (Durable Objects simulados, `node --test`); el `npm test`
  de la raíz los corre solos. Sin URL, ids ni nombres reales en el repo (`ejemplo.workers.dev`).
- **Formatos (los usa la interfaz del celular):** `houseId`, `d` (id del dispositivo) = 16 bytes al azar en base64url (22 letras); clave `k` y
  `pcKey` = 32 bytes en base64url (43). Pedido `POST /h/<houseId>/r` con `{ d, n, iv, c }`: `iv` = 12 bytes y `c` = texto cifrado + etiqueta
  de 16 bytes, los dos en base64url sin relleno (es lo que da WebCrypto). Respuesta del relevo: `200 { iv, c }`, o `400 { code: 'bad' }` (la PC
  no pudo descifrar o no reconoce al dispositivo, sin más detalle), `503 pc-offline`, `504 timeout`, `429 rate-limit|busy`, `413 too-big`.
  AAD `lpcv1|<houseId>|<d>|q|<n>` (ida) y `...|r|<n>` (vuelta). Contenido de ida `{ op, args }`, de vuelta `{ status, body }`.
- **Módulo `remote` (`backend/remote/`, `{ name: 'remote', critical: false }` en `createModules`, después de `orders`):** `index.js` (`createRemote`:
  módulo y `control`), `client.js` (WebSocket de Node, reconexión 1, 2, 5, 10, 30, 60 s, `ping` cada 30 s, `stop()` en menos de 2 s), `crypto.js`
  (AES-256-GCM con `node:crypto`, respuestas siempre `null` sin detalle), `config.js` (`remote.json`, dirección del relevo), `handler.js` (lista blanca),
  `default.js` (lo cablea a la PC). `service.js` crea **un solo** `createAuth()` y lo pasa a `createDefaultServer` (parámetro `auth`) y al módulo.
- **`<datos>\remote.json`:** `{ enabled, relayUrl, houseId, pcKey, devices: [{ id, pairedDeviceId, name, key, createdAt, lastSeenAt, counter }] }`. Se
  escribe entero a un temporal que se protege con `icacls` (solo ese usuario de Windows, como `programs.json`) y se renombra. Roto: el módulo queda
  apagado y la pantalla lo avisa; cargar la dirección de nuevo lo arregla. Apagado por defecto: sin configurar y prendido no se conecta a nada.
- **`relayUrl`:** solo `https://nombre`, con `.workers.dev` o dominio propio; sin IP, `http`, puerto, ruta, usuario ni consulta (`validateRelayUrl`).
  `POST /api/remote/setup` además prueba `GET /health` antes de guardar.
- **Lista blanca:** solo `search`, `profiles`, `orders.list`, `orders.create` (con `via: 'remoto'`, queda `requestedBy: 'remoto'`) y `orders.cancel`.
  Atiende con el mismo `ordering` de las rutas (nunca una llamada HTTP a sí misma). Cualquier otra op: `403 forbidden`. Con la función `order`
  apagada, las cinco dan `403 feature-off`. Cancelar es lo de casa: solo un pedido de la app en espera, sin contraseña (`409 sent` si ya está enviado).
  `orders.list` va sin el progreso de las descargas (eso sale del estado completo, que no se usa por el relevo).
- **Contador:** `n` tiene que ser mayor al último guardado de ese dispositivo; se mueve **solo después de descifrar bien** (nadie lo quema sin la
  clave) y se guarda en el archivo antes de atender. Un celular que se quita del emparejamiento de la app (`auth.hasDevice`) deja de valer enseguida.
- **Rutas (`createApp`, parámetro `remote`):** `GET /api/remote` (PC: todo menos claves; red con sesión: solo `{ enabled, connected }`);
  `POST /api/remote/setup|enable|disable` y `/devices/<id>/remove` solo desde la app de la PC (como `/api/setup`). `POST /api/remote/my-phone` solo
  desde un celular emparejado con sesión (red local o Tailscale), nunca desde la PC ni por el relevo: crea o **renueva** su dispositivo (misma id,
  clave nueva, contador en 0) y devuelve `{ u, h, d, k }`. Un celular por dispositivo emparejado, hasta 20.
- **Registro:** `pedido remoto, op <op>, <status>`; nunca títulos, búsquedas, claves, nombres ni la dirección del relevo.
- **Probar:** `test/remote-*.test.js` (con `test/remote-fakes.js`: WebSocket, temporizadores y archivos simulados) y el de punta a punta
  (`test/remote-e2e.test.js`: celular con WebCrypto -> Worker simulado -> módulo -> respuesta descifrada). **Nunca** conectar el servicio a un relevo
  real ni arrancarlo con la carpeta de datos real desde una prueba.

### Fuera de casa: la interfaz

- **PC, Ajustes → "Fuera de casa":** dirección del relevo ("Probar y guardar"), estado, prender o apagar, celulares activados con "Quitar", y
  "Cómo publicar tu propio relevo". **Celular en casa:** "Usar fuera de casa" (`/api/remote/my-phone`) guarda `{ u, h, d, k, n }` en
  `localStorage` `lp-cine-vault-2:fuera`, aparte del emparejamiento; "Dejar de usar" y "Olvidar esta PC" lo borran.
- **`ui/remote-logic.js`** (puro: lista blanca `remoteCallFor`, AAD, AES-GCM con WebCrypto, errores) y **`ui/remote.js`** (contador guardado ANTES de
  mandar, un pedido por vez). `conn.js` desvía al relevo solo cuando no encuentra la PC; cualquier otra llamada falla sin salir del celular.
- **Modo remoto:** barra "Fuera de casa", solo Pedir, Pedidos (solo "Cancelar" en lo que espera; "Pedido desde afuera" para `remoto`) y Ajustes
  mínimo. Vuelve solo al modo normal al encontrar la PC.
- **CSP:** `connect-src 'self' http: https:`: la dirección del relevo es de cada persona y no se puede fijar; `remote.js` la valida antes de usarla.
- **Vista previa:** `?scenario=remote|remote-off|remote-down&mobile=1` (relevo simulado con cifrado real y clave inventada).
- **`test/remote-cross.test.js`** prueba el código real del celular contra el de la PC (cifrado en los dos sentidos y la misma lista blanca).
  Probado también con `npx wrangler dev` (el programa de Cloudflare, solo en 127.0.0.1, sin publicar): PC apagada, preflight CORS, pedido cifrado
  ida y vuelta, clave falsa rechazada y segunda PC con otra clave rechazada.

