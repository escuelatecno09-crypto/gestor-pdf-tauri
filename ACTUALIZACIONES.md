# Actualización automática

La app comprueba al arrancar si hay una versión nueva en **GitHub Releases** y,
si la hay, ofrece instalarla (descarga firmada). No necesitas tener ningún
ordenador encendido: GitHub aloja las descargas.

## Cómo funciona

1. Al abrir la app comprueba si hay internet (conexión TCP a `github.com`).
2. Si la hay, consulta el archivo `latest.json` de la última release.
3. Si la versión publicada es mayor que la instalada, muestra un aviso
   ("Actualización disponible") y el usuario decide si instalar.
4. Al aceptar: descarga, verifica la firma, instala y reinicia la app.

También hay un botón **"Buscar actualizaciones"** en ⚙️ Configuración.

## Piezas ya configuradas

- Plugins `tauri-plugin-updater` y `tauri-plugin-process` (Rust) y sus
  equivalentes JS.
- Clave pública en `src-tauri/tauri.conf.json` → `plugins.updater.pubkey`.
- Endpoint en `plugins.updater.endpoints`:
  `https://github.com/escue/gestor-pdf-tauri/releases/latest/download/latest.json`
- `bundle.createUpdaterArtifacts: true` para que el build genere los archivos
  firmados de actualización.

> ⚠️ **CAMBIA `escue/gestor-pdf-tauri`** por tu usuario/repositorio reales de
> GitHub en `tauri.conf.json` (el endpoint) antes de la primera publicación.

## La clave de firma (IMPORTANTE)

- Privada: `.tauri/gestorpdf.key` — **secreta**. Si la pierdes, no podrás firmar
  futuras actualizaciones y dejarán de funcionar. Haz una copia de seguridad en
  un sitio seguro (no en el repositorio). Ya está en `.gitignore`.
- Pública: `.tauri/gestorpdf.key.pub` — ya está copiada dentro de
  `tauri.conf.json`. Esta puede compartirse.
- **Contraseña de la clave: `gestorpdf2026`**. Hay que pasarla al construir con
  la variable `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (ver comando abajo). Sin ella,
  el build se queda colgado pidiéndola por teclado. Puedes cambiarla regenerando
  la clave (`npx tauri signer generate --ci -p "NUEVA" -w .tauri/gestorpdf.key -f`),
  pero entonces tendrás que actualizar la `pubkey` en `tauri.conf.json`.

## Publicar una versión nueva (lo que harás cada vez)

1. **Sube el número de versión** en estos dos archivos (deben coincidir):
   - `package.json` → `"version"`
   - `src-tauri/tauri.conf.json` → `"version"`

   Ejemplo: `0.1.0` → `0.1.1`. La app solo se actualiza si la versión publicada
   es **mayor** que la instalada.

2. **Compila firmando.** Hay que pasar la ruta de la clave privada **y su
   contraseña** (si falta la contraseña, el build se cuelga pidiéndola):

   ```powershell
   $env:TAURI_SIGNING_PRIVATE_KEY = "$PWD\.tauri\gestorpdf.key"
   $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "gestorpdf2026"
   npm run tauri build
   ```

3. Tras el build, en `src-tauri/target/release/bundle/nsis/` tendrás:
   - El instalador / artefacto de actualización:
     `Gestor de Publicaciones PDF_0.1.1_x64-setup.exe`
   - Su firma: `Gestor de Publicaciones PDF_0.1.1_x64-setup.exe.sig`

   > En esta versión de Tauri, en Windows **el propio `-setup.exe` es el
   > artefacto de actualización** (no hay `.nsis.zip`). El updater descarga ese
   > `.exe` y lo verifica con el `.sig`.

4. **Crea una Release en GitHub** (pestaña *Releases* → *Draft a new release*):
   - Tag de la versión, p. ej. `v0.1.1`.
   - Sube como adjuntos: el `-setup.exe` y su `-setup.exe.sig`.
   - Sube también un archivo **`latest.json`** (ver plantilla abajo).
   - Publica la release.

   A partir de ese momento, las apps instaladas detectarán la nueva versión la
   próxima vez que se abran.

## Plantilla de `latest.json`

> ⚠️ **El `latest.json` debe guardarse en UTF-8 SIN BOM.** Si lo creas con
> PowerShell usando `Set-Content -Encoding utf8` (en Windows PowerShell 5.1) se
> añade un BOM invisible al principio y la app falla con
> *"error decoding response body"*. Para escribirlo sin BOM:
> ```powershell
> [System.IO.File]::WriteAllText($ruta, $contenido, (New-Object System.Text.UTF8Encoding($false)))
> ```
> (o usa cualquier editor que guarde en "UTF-8" a secas, no "UTF-8 con BOM").

Pega el contenido del archivo `-setup.exe.sig` dentro de `"signature"`, y ajusta
versión, fecha, notas y la URL del `-setup.exe`:

```json
{
  "version": "0.1.1",
  "notes": "Descripción de las novedades de esta versión.",
  "pub_date": "2026-06-11T00:00:00Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "CONTENIDO_DEL_ARCHIVO_-setup.exe.sig",
      "url": "https://github.com/escue/gestor-pdf-tauri/releases/download/v0.1.1/Gestor.de.Publicaciones.PDF_0.1.1_x64-setup.exe"
    }
  }
}
```

> Nota: en la URL, GitHub sustituye los espacios del nombre por puntos. Copia la
> URL real del adjunto desde la página de la release para no equivocarte.

## Notas

- La primera versión que instale el usuario debe llevar ya todo esto integrado;
  a partir de ahí las siguientes llegan solas.
- En Windows el formato de actualización usado es el instalador NSIS (`-setup.exe`).
- Si no hay internet, la comprobación falla en silencio y la app funciona
  normal sin conexión.
