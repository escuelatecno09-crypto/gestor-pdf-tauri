import { defineConfig } from "vite";

// Configuración pensada para Tauri.
export default defineConfig({
  // Evita que Vite limpie la pantalla y oculte los errores de Rust.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      // No vigilar la carpeta de compilación de Rust (evita errores EBUSY).
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2021",
    // pdf.js usa top-level await en su worker.
    sourcemap: false,
  },
});
