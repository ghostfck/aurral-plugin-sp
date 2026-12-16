# Spotify TagFix — Plugin para Aurral

Plugin oficial-compatible para [Aurral](https://github.com/lklynet/aurral) que corrige automáticamente las etiquetas (metadata) de las canciones **recién descargadas por Aurral** usando datos de Spotify

## ¿Qué hace?

- Escucha exclusivamente el evento **`download.finished`** de Aurral (no toca el resto de tu biblioteca ya ordenada).
- Deja cada canción **en la misma carpeta donde Aurral la descargó**.
- Procesa cada descarga casi al instante (~300 ms después de terminar) en segundo plano sin superar nunca el límite de 10 segundos de Aurral.
- Mantiene una cola persistente (`queue.json`) y una tarea de respaldo cada 15 minutos (`schedule: "15m"`) por si un lote grande se interrumpe.
- Reescribe los tags con **`ffmpeg` en modo copia sin pérdida (`-c copy`)** y reemplazo atómico en `.mp3`, `.flac`, `.m4a`, `.mp4`, `.ogg`, `.opus`, `.wav`, `.aiff`, `.aac` y `.wv`.
- Actualiza: **título**, **artista(s)** (separados por coma `, ` por defecto), **artista del álbum**, **álbum**, **año**, **número de pista**, **total de pistas** y, opcionalmente, la **portada de Spotify**.
- Conserva las etiquetas previas que Spotify no provee (como `genre` y `AURRAL_IDS` de Aurral).
- Al terminar un lote con cambios, solicita automáticamente un refresco rápido a Aurral (`POST /library/refresh`) para que veas la metadata nueva de inmediato.

## Instalación en Aurral (desde GitHub — recomendado)

1. Crea un repositorio en GitHub (por ejemplo `aurral-spotify-tagfix`) y sube el contenido de esta carpeta:
   ```bash
   git init
   git add .
   git commit -m "Initial release: Spotify TagFix plugin v1.0.0"
   git branch -M main
   git remote add origin https://github.com/TU_USUARIO/aurral-spotify-tagfix.git
   git push -u origin main
   ```
2. En tu servidor Aurral (Docker Linux), abre **Settings → Plugins**.
3. Pega la URL de tu repositorio de GitHub (`https://github.com/TU_USUARIO/aurral-spotify-tagfix`).
4. Aurral detectará automáticamente el plugin **`spotify-tagfix`** (carpeta `spotify-tagfix/`). Instálalo y actívalo.
5. Pulsa el botón **Test** en la página del plugin para comprobar que `ffmpeg` y Spotify responden correctamente.

> **Instalación manual alternativa:** copia únicamente la carpeta `spotify-tagfix/` dentro de la carpeta `plugins/` del volumen de datos de tu contenedor Docker de Aurral.

## Ajustes disponibles en Aurral

| Ajuste | Por defecto | Qué hace |
| --- | --- | --- |
| **Separador de artistas** | `, ` | Cómo se unen varios artistas (ej. `Daft Punk, Julian Casablancas`). |
| **Incrustar portada de Spotify** | Desactivado | Descarga e incrusta la portada oficial de Spotify en MP3/FLAC/M4A/MP4. |
| **Aceptar singles sin priorizar álbum** | Desactivado | Por defecto prefiere el álbum oficial frente al single. |
| **Confianza mínima (0–100)** | `70` | Puntaje mínimo para aplicar cambios y evitar falsos positivos. |
| **Pausa entre consultas (ms)** | `250` | Tiempo mínimo entre consultas a Spotify para evitar bloqueos (HTTP 429). |
| **Artistas protegidos** | *(vacío)* | Nombres con comas o símbolos que no deben dividirse al comparar (ej. `Tyler, The Creator`, `AC/DC`). |
| **Ruta de ffmpeg** | `ffmpeg` | Ejecutable de `ffmpeg` (ya viene incluido en la imagen Docker oficial de Aurral). |

## Pruebas locales

Requiere Node 20+ y `ffmpeg` en el `PATH`:

```bash
node --test tests/plugin.test.mjs
```

## Estructura

- `spotify-tagfix/manifest.json` — Declaración de capacidades y ajustes para Aurral (`api: 1`).
- `spotify-tagfix/index.js` — Código autocontenido (cero dependencias externas).
- `tests/plugin.test.mjs` — Pruebas unitarias, escritura real con `ffmpeg` en MP3/FLAC/M4A/MP4 y prueba en vivo contra Spotify.
