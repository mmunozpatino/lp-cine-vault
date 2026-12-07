# LP Cine Vault (app única)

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
   `LP-Cine-Vault.apk`, `LP-Cine-Vault-Setup.exe` y `version.json` (novedades, tamaño y SHA-256).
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
| `npm run dist` | Instalador `dist\LP-Cine-Vault-Setup.exe` (NSIS, por usuario, sin administrador) |
| `npm run apk` | `dist\LP Cine Vault.apk`; firmado con `~/.lp-cine-vault-firma` si existe, si no de depuración |

- `backend/`: sin dependencias de npm, solo módulos nativos. `server.js` (rutas y programas; `createApp`, `createDefaultServer`),
  `service.js` (punto de entrada del servicio), `service-modules.js`, `service-log.js`, `service-lock.cjs`, `supervisor.js`,
  `paths.cjs` (carpeta de datos, puerto) y `ports.cjs` (lee la configuración del bot, solo lectura).
- `electron/`: ventana, bandeja, `backend.cjs` (lanza y frena el servicio), `updater.cjs` (actualiza Windows).
- `ui/index.html`: **interfaz vieja y provisoria**, heredada de lp-media-center; las pantallas nuevas vienen en la pieza 3.
- `android/`: Capacitor, paquete `ar.lp.cinevault`; `AppUpdater.java` y `LpNetworkPlugin.java` actualizan el APK.
- `scripts/`: versiones (`build-info`, `changelog`, `version-json`), `build-apk`, `firewall.ps1`, `reinstalar.ps1`.

**Identidad (convive con la app anterior sin tocarla):** paquete `lp-cine-vault`, `productName` y `.exe` "LP Cine Vault", appId
`ar.lp.cinevault`, puerto **8797** (la anterior usa 8787), origen `app://lp-cine-vault`, datos en `%USERPROFILE%\.lp-cine-vault`
(`auth.json`, `features.json`, `pausa.json`, `jellyfin.key`, `service.log`). Clave de firma local en `~/.lp-cine-vault-firma`.
La configuración del bot sigue en `%USERPROFILE%\.cine-vault\config.json` y solo se lee. Para pruebas, `LP_CINE_VAULT_DATA`,
`LP_CINE_VAULT_PORT` y `LP_CINE_VAULT_HOST` cambian carpeta, puerto y dirección (la app instalada no los usa).
`scripts/firewall.ps1` crea la regla "LP Cine Vault (LAN y Tailscale)" para el 8797 (hay que correrla con administrador y el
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
  entonces cierra "LP Cine Vault.exe", **nunca** "LP Media Center.exe") y `npm run service:stop`.
- **Registro:** `%USERPROFILE%\.lp-cine-vault\service.log`, lo escribe solo el supervisor (el servicio le manda las líneas por
  el canal), con tope de 512 KB (pasa a `service.log.1` y empieza otro) y sin claves (`redact` en `service-log.js`).
- **Módulos (`backend/service-modules.js`):** cada uno es `{ name, start(context), stop(), critical? }`; se arrancan en orden y
  se frenan al revés (8 s de tope cada uno). Un módulo que falla no tira a los demás y queda en estado `failed` con su error.
  `critical: true` (solo `http`) hace que el servicio termine si ese módulo falla, para que el supervisor lo reintente.
  **Dónde se enchufa uno nuevo, por ejemplo el bot de Telegram:** en `createModules` de `backend/service.js`.
- **`GET /api/service`:** `{ version, startedAt, pid, memoryBytes, modules: [{ name, state, since, error, critical }] }`.
  Mismas reglas de acceso que `/api/status` (desde la PC sin login; desde la red, con sesión). `version` viene de `LP_VERSION`
  (la pasa la app) o de `ui/build-info.json`; sin eso, `dev`.

## Actualizaciones (implementadas igual que en lp-media-center)

Repo `mmunozpatino/lp-cine-vault`. Todo lo decide la parte nativa, nunca la interfaz; ni la última versión ni `version.json`
usan la API de GitHub (60 consultas por hora por IP). `electron/updater.cjs` (Windows) y `AppUpdater.java` (Android) leen la
redirección de `releases/latest`, bajan `version.json` y comprueban tamaño y SHA-256. En Windows, "Actualizar ahora" frena antes
el servicio (`stopBackend`) y corre el instalador con `--updated /S --force-run`, que lo vuelve a abrir.

- **Workflow** (`.github/workflows/version.yml`): push a `main` -> tests -> APK firmado y instalador -> release `v0.1.<corrida>`
  con `LP-Cine-Vault.apk`, `LP-Cine-Vault-Setup.exe` y `version.json`. **Sin los secretos `ANDROID_KEYSTORE_BASE64` y
  `ANDROID_KEYSTORE_PASSWORD` falla en el primer paso**, antes de compilar y de publicar (nunca sale un APK sin firmar o de
  depuración). Las acciones y los commits de GitHub Actions son los mismos que en la referencia.
- **Sin ninguna release todavía:** no es un error. La redirección va a la lista de versiones (o da 404): la parte nativa
  devuelve "sin versión", la interfaz dice "Ya tenés la última versión" y no muestra nada molesto.
- **Changelog:** `scripts/changelog.mjs` anda sin tag anterior (la primera versión lleva todos los commits).
- **Primera versión:** hay que generar una clave de firma propia (otra que la de la app anterior: el appId es otro) y cargar los
  dos secretos antes del primer push.

## Convivencia con la app anterior

`lp-media-center` sigue instalada en el servidor real hasta la mudanza (etapa 6). Para no pisarla, esta app usa otro
identificador (`ar.lp.cinevault`), otra carpeta y otro puerto que el 8787. La app anterior no se actualiza sola a esta:
la primera vez se instala a mano.
