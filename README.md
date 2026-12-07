# LP Cine Vault

Una sola app, con un solo instalador, para pedir películas y series y verlas en Jellyfin. Para Windows y Android.

En desarrollo: todavía no hay versiones para descargar.

## Qué hay hoy

- **Servicio de fondo:** el servidor anda sin ventana abierta. Un supervisor liviano lo levanta al iniciar sesión y lo vuelve a
  levantar si se cae, con espera creciente. Cerrar la ventana o salir desde la bandeja no lo corta. Su registro está en
  `%USERPROFILE%\.lp-cine-vault\service.log`.
- **Actualización dentro de la app**, en la PC y en el celular: avisa al abrir y cada pocas horas, y se puede pedir en Ajustes con
  "Buscar actualizaciones". Las novedades salen de los mensajes de commit.
- Interfaz provisoria, heredada de la app anterior; las pantallas nuevas vienen después.

## Para desarrollar

Hace falta Node 22 o más nuevo.

```text
npm ci          instala
npm start       servicio y app, sin empaquetar
npm test        tests (usan carpetas temporales y programas simulados)
npm run dist    instalador de Windows en dist\
npm run apk     APK de Android en dist\
```

Más detalle (estructura, servicio, puerto 8797, carpeta de datos, publicación) en `CLAUDE.md`.

Usala solo con contenido que tengas derecho a descargar. La app no incluye ni recomienda fuentes.
