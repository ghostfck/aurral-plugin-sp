# PROJECT_STATE — Aurral Plugin `spotify-tagfix`

## Estado actual
- **Hito completado:** **v1.0.1** — Compatibilidad de `manifest.json` con versiones estables de Aurral (`protectedArtists` pasó de `type: "tags"` a `type: "text"` separado por `;` y se omitieron campos opcionales sin uso).
- **Ubicación:** `C:\Users\I7 8VS GEN\Downloads\ANTIGRAVITY\tests\aurral plugin`
- **Repositorio GitHub:** `https://github.com/ghostfck/aurral-plugin-sp`
- **Dependencias externas:** **0** (solo módulos nativos de Node + `ffmpeg` incluido en el Docker oficial de Aurral).

## Decisiones técnicas tomadas
1. **Alcance exclusivo a descargas nuevas (`download.finished`):**
   - Sin acciones de menú (`actions: []`) para no tocar la biblioteca ya corregida.
   - Los archivos permanecen exactamente donde Aurral los descarga (sin mover carpetas).
2. **Ejecución casi inmediata + red de seguridad (`schedule: "15m"`):**
   - `download.finished` solo encola en `dataFolder/queue.json` (retorna en < 10 ms para no exceder nunca el límite de 10 s de Aurral ni activar el apagado automático tras 3 fallos).
   - Dispara un drenaje inmediato en segundo plano (~300 ms de espera para agrupar pistas de un mismo álbum y aprovechar la caché).
   - Si el proceso se detiene por inactividad (`IDLE_MS = 60s` en Aurral) a mitad de un lote grande, `schedule: "15m"` retoma automáticamente lo pendiente en `queue.json`.
3. **Cliente Spotify anónimo (port de TagFix `src/spotify.rs`):**
   - Autenticación Web Player con TOTP v61 + `clienttoken` + GraphQL Pathfinder (`searchDesktop` y `getAlbum`), con caché local en `dataFolder/spotify-cache.json`, control de pausa y reintento ante HTTP 429/401.
   - Puntuación 40/35/25 (título/artista/álbum), protección de artistas con coma/símbolos, guardia de variantes (remix/live/acoustic/demo/instrumental) y preferencia por versión de álbum frente a single.
4. **Etiquetado seguro con `ffmpeg` (sin `ffprobe`):**
   - El Docker oficial de Aurral incluye `ffmpeg` pero **no `ffprobe`**; la lectura usa `ffmpeg -f ffmetadata -`.
   - Escritura con `-c copy -map_metadata 0` a archivo temporal hermano + `fs.rename` atómico, `-id3v2_version 3` en MP3 y `-movflags +faststart+use_metadata_tags` en M4A/MP4 para preservar `AURRAL_IDS` y `genre`.
   - Si falla la incrustación de portada en un archivo concreto, reintenta automáticamente solo con tags de texto para no perder la corrección.
5. **Refresco automático en Aurral (`apiAccess: true`):**
   - Al terminar un lote con al menos un archivo actualizado, llama a `POST /library/refresh` con `{ mode: "quick" }`.
6. **Empaquetado listo para instalación por GitHub en Aurral:**
   - El plugin vive en la subcarpeta `spotify-tagfix/` (`id` exacto del manifiesto), de modo que `pluginInstaller.ts` de Aurral copia solo `spotify-tagfix/` y deja fuera `tests/`, `README.md` y `PROJECT_STATE.md`.

## Archivos creados
- `spotify-tagfix/manifest.json`
- `spotify-tagfix/index.js`
- `tests/plugin.test.mjs`
- `.gitignore`
- `README.md`
- `PROJECT_STATE.md`

## Pruebas y verificaciones
- `node --test tests/plugin.test.mjs`: **4 passed, 0 failed** (4.2 s):
  1. Validación estricta de `manifest.json` contra el esquema de Aurral.
  2. Matcher: artistas protegidos, guardia de variantes y prioridad de álbum sobre single.
  3. Escritura real con `ffmpeg` en `.mp3`, `.flac`, `.m4a` y `.mp4` preservando `AURRAL_IDS` y `genre`.
  4. Prueba en vivo de `plugin.test()`, evento `download.finished` + drenaje inmediato con portada en FLAC + llamada a `POST /library/refresh`.

## Siguiente paso pendiente
1. Inicializar/subir esta carpeta a un repositorio de GitHub y pegar la URL en **Aurral → Settings → Plugins**.
2. Pulsar **Test** en Aurral para verificar la conexión desde tu PC secundaria (Docker Linux) y descargar una canción de prueba.
