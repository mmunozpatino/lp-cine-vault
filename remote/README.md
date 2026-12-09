# Relevo de "Fuera de casa"

Un Worker de Cloudflare que le permite al celular buscar, pedir, ver y cancelar pedidos sin estar en casa, sin Tailscale y sin
abrir puertos en el router. La PC se conecta hacia afuera y el relevo solo pasa mensajes **cifrados de punta a punta**: Cloudflare
no puede leer títulos, búsquedas ni claves.

Lo publica una sola persona, en su cuenta gratuita de Cloudflare, y lo comparten ella y uno o dos amigos. Cada uno tiene su propio
servidor (su propia "casa"); nadie se conecta al servidor de otro. Por defecto entran hasta 5 casas (`MAX_HOUSES` en `wrangler.toml`).

## Publicarlo (una sola vez)

Hace falta Node 22 o más nuevo y una cuenta gratuita de Cloudflare. Desde esta carpeta:

```text
cd remote
npx wrangler login
npx wrangler deploy
```

- `login` abre el navegador para que entres a tu cuenta. No hay claves ni secretos que cargar.
- `deploy` publica el Worker `lp-cine-vault-2-remoto` y te muestra su dirección, algo como `https://lp-cine-vault-2-remoto.<tu-usuario>.workers.dev`.
- Probalo: abrí `<dirección>/health` en el navegador y tiene que decir `{"ok":true,"v":1}`.

Después pasales la dirección a tus amigos. En la app de cada PC: **Ajustes → Fuera de casa**, pegar la dirección y prender.

## Cambiar el tope de casas

En `wrangler.toml`, `MAX_HOUSES = "5"` (de 1 a 100). Volvé a correr `npx wrangler deploy`. Una casa nueva por encima del tope
recibe un 403 `full`; las que ya existen siguen entrando.

## Cómo está hecho

- `src/index.js`: las rutas (`GET /health`, `GET /h/<casa>/pc` para el WebSocket de la PC y `POST /h/<casa>/r` para el celular).
- `src/relay.js`: `Relay`, un Durable Object por casa, con la API de hibernación de WebSocket. Guarda solo `sha256` de la clave de la PC
  (la primera que se presenta es la que vale). Una PC por casa: una conexión nueva válida cierra la anterior.
- `src/registry.js`: `Registry`, un solo Durable Object que recuerda qué casas existen para aplicar el tope.
- Sin dependencias de ejecución, sin KV, sin D1 y sin secretos. El Worker no guarda ni registra cuerpos.

## Probarlo

```text
cd remote
npm test
```

Usa `node --test` con un entorno de Durable Objects simulado (sin `wrangler dev` y sin red). También corre con el `npm test` de la raíz.
