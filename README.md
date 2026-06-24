# Gestor de Publicaciones PDF (Tauri)

Reescritura en **Rust + TypeScript + HTML/CSS** del gestor de PDFs original
(PyQt6), usando [Tauri v2](https://tauri.app) para el backend nativo y
[pdf.js](https://mozilla.github.io/pdf.js/) para la previsualización.

## Funcionalidad

- Tabla de PDFs con Nombre, Número, Comentario y Stock.
- Añadir PDFs (se copian a la carpeta interna `pdfs/`).
- Previsualización en miniatura y vista ampliada con zoom (rueda del ratón).
- Búsqueda por nombre o comentario.
- Asignar metadatos a la selección.
- Importar / exportar la biblioteca en JSON (también lee `.splib`).
- Configuración de tema (claro/oscuro), color de texto y tamaño de fuente.

## Guardado seguro (la clave)

El guardado **fusiona** en vez de sobrescribir:

1. Antes de escribir hace un **backup con fecha** en `backups/`.
2. Las entradas ya guardadas **nunca se borran** porque la tabla tenga menos.
3. Los PDFs nuevos se añaden **al final**.
4. Si un PDF ya guardado tiene **metadatos distintos**, se pide
   **confirmación** para sobrescribirlos (puedes elegir cuáles).
5. **Al cerrar la app**, guarda en modo seguro (fusiona, sin sobrescribir nada
   ni borrar). Cerrar con la tabla vacía o incompleta no destruye la
   biblioteca.

> El borrado explícito (botón 🗑️) sí elimina el archivo y la entrada, porque es
> una acción intencionada.

## Dónde se guardan los datos

En el directorio de datos de la app del sistema operativo
(`app_data_dir`), p. ej. en Windows:
`C:\Users\<usuario>\AppData\Roaming\com.escue.gestorpdf\`

- `datos_guardados.json` — la biblioteca.
- `settings.json` — la configuración.
- `pdfs/` — los PDFs copiados.
- `backups/` — copias con marca de tiempo.

## Requisitos

- Node.js + npm (ya instalados).
- Rust + cargo (ya instalados).
- En Windows: **WebView2** (incluido en Windows 11) y las *Build Tools de
  Visual Studio* con el componente C++ (necesario para compilar Rust en
  Windows).

## Cómo ejecutar

```powershell
cd gestor-pdf-tauri
npm install
npm run tauri dev
```

La primera vez, `cargo` compilará las dependencias de Rust (tarda un poco).

## Compilar el ejecutable

Para `tauri build` necesitas iconos. Genera el set a partir de una imagen:

```powershell
npm run tauri icon ruta\a\tu_icono.png
npm run tauri build
```

## Estructura

```
gestor-pdf-tauri/
├── index.html            # Layout de la interfaz
├── src/
│   ├── main.ts           # Toda la lógica del frontend
│   └── styles.css        # Estilos (tema claro/oscuro)
├── src-tauri/
│   ├── src/lib.rs        # Backend: comandos y guardado por fusión
│   ├── src/main.rs       # Punto de entrada
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   └── capabilities/default.json
├── package.json
├── tsconfig.json
└── vite.config.ts
```
