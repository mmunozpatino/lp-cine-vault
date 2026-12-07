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

## Convivencia con la app anterior

`lp-media-center` sigue instalada en el servidor real hasta la mudanza (etapa 6). Para no pisarla, esta app usa otro
identificador (`ar.lp.cinevault`), otra carpeta y otro puerto que el 8787. La app anterior no se actualiza sola a esta:
la primera vez se instala a mano.
