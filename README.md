# LP Cine Vault 2.0

Una sola app, con un solo instalador, para pedir películas y series y verlas en Jellyfin. Para Windows y Android.

En desarrollo: todavía no hay versiones para descargar.

## Qué hay hoy

- **Servicio de fondo:** el servidor anda sin ventana abierta. Un supervisor liviano lo levanta al iniciar sesión y lo vuelve a
  levantar si se cae, con espera creciente. Cerrar la ventana o salir desde la bandeja no lo corta. Su registro está en
  `%USERPROFILE%\.lp-cine-vault-2\service.log`.
- **Actualización dentro de la app**, en la PC y en el celular: avisa al abrir y cada pocas horas, y se puede pedir en Ajustes con
  "Buscar actualizaciones". Las novedades salen de los mensajes de commit.
- **Bot de Telegram incluido:** el servicio puede atender un bot de Telegram para pedir películas y series, sin Cloudflare ni
  otro programa. Se configura con el token de @BotFather y una clave de TMDB (se configura en Ajustes → Telegram). Sin configurar queda en reposo. Con la PC apagada no contesta, pero Telegram guarda los
  mensajes 24 horas. Necesita Node 22 o más nuevo (`node:sqlite`; la app trae Node 24).
- **Pedir desde la app**, en la PC y en el celular: se busca una película o serie (la búsqueda la hacen Radarr y Sonarr, sin clave extra), se elige
  cómo la querés (1080 Latino, Subtitulado o Cualquiera, y 4K si el servidor tiene esos perfiles) y se pide. Si Radarr o Sonarr están apagados, el pedido
  espera y se manda solo cuando vuelvan. Pedidos junta en un listado lo pedido desde la app, el celular, Telegram o Seerr, con su estado y "Ver opciones"
  si algo falla.
- **Pantallas nuevas:** Inicio (un semáforo que dice si todo anda, los pedidos en curso, lo que llegó a Jellyfin y, en la PC, el centro de
  control para frenar y arrancar todo), Pedir, Pedidos, Ajustes (calidad, carpetas, Telegram, subtítulos, celulares y versión) y Ajustes avanzados
  (una tarjeta por programa: frenar, prender, entrar a su admin, ver su clave). En la PC con barra lateral y en el celular con barra de abajo.

## Para desarrollar

Hace falta Node 22 o más nuevo.

```text
npm ci          instala
npm start       servicio y app, sin empaquetar
npm test        tests (usan carpetas temporales y programas simulados)
npm run preview vista previa de la interfaz con datos simulados (http://127.0.0.1:8899/?scenario=ok)
npm run dist    instalador de Windows en dist\
npm run apk     APK de Android en dist\
```

Más detalle (estructura, servicio, puerto 8797, carpeta de datos, publicación) en `CLAUDE.md`.

Usala solo con contenido que tengas derecho a descargar. La app no incluye ni recomienda fuentes.
