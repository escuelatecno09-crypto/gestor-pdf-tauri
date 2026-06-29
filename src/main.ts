import "./styles.css";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open, save } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import * as pdfjsLib from "pdfjs-dist";
// El worker de pdf.js se carga como URL gracias a Vite (?url).
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

// ---------------------------------------------------------------------------
// Tipos (deben coincidir con los structs de Rust)
// ---------------------------------------------------------------------------
interface PdfEntry {
  nombre: string;
  numero: string;
  comentario: string;
  stock: string;
}
interface Conflict {
  nombre: string;
  guardado: PdfEntry;
  actual: PdfEntry;
}
interface SaveResult {
  status: "saved" | "conflicts";
  total: number;
  nuevos: number;
  conservados: number;
  conflicts: Conflict[];
  backup: string | null;
}

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
let entries: PdfEntry[] = [];
const selected = new Set<number>(); // índices de fila seleccionados

// ---------------------------------------------------------------------------
// Helpers DOM
// ---------------------------------------------------------------------------
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T =>
  document.querySelector(sel) as T;

// ---------------------------------------------------------------------------
// Tabla
// ---------------------------------------------------------------------------
function renderTable(): void {
  const body = $("#tabla-body");
  body.innerHTML = "";

  entries.forEach((e, idx) => {
    const tr = document.createElement("tr");
    if (selected.has(idx)) tr.classList.add("selected");
    tr.dataset.idx = String(idx);

    for (const val of [e.nombre, e.numero, e.comentario, e.stock]) {
      const td = document.createElement("td");
      td.textContent = val ?? "";
      tr.appendChild(td);
    }

    tr.addEventListener("click", (ev) => onRowClick(idx, ev));
    body.appendChild(tr);
  });

  applySearch();
}

function onRowClick(idx: number, ev: MouseEvent): void {
  if (ev.ctrlKey || ev.metaKey) {
    // Alternar selección múltiple.
    if (selected.has(idx)) selected.delete(idx);
    else selected.add(idx);
  } else {
    // Selección simple.
    selected.clear();
    selected.add(idx);
  }
  renderTable();
  scheduledPreview();
}

// ---------------------------------------------------------------------------
// Búsqueda (filtra filas ocultándolas)
// ---------------------------------------------------------------------------
function applySearch(): void {
  const texto = ($("#search") as HTMLInputElement).value.toLowerCase();
  const rows = document.querySelectorAll<HTMLTableRowElement>("#tabla-body tr");
  rows.forEach((row) => {
    const idx = Number(row.dataset.idx);
    const e = entries[idx];
    const match =
      !texto ||
      e.nombre.toLowerCase().includes(texto) ||
      e.comentario.toLowerCase().includes(texto);
    row.style.display = match ? "" : "none";
  });
}

// ---------------------------------------------------------------------------
// Previsualización con pdf.js (debounce 200ms)
// ---------------------------------------------------------------------------
let debounceTimer: number | undefined;
let previewToken = 0;

function scheduledPreview(): void {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(renderPreview, 200);
}

async function renderToCanvas(nombre: string, scale: number): Promise<HTMLCanvasElement> {
  const bytes = await invoke<number[]>("read_pdf", { nombre });
  const data = new Uint8Array(bytes);
  const doc = await pdfjsLib.getDocument({ data }).promise;
  try {
    const page = await doc.getPage(1);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    return canvas;
  } finally {
    doc.destroy();
  }
}

async function renderPreview(): Promise<void> {
  const token = ++previewToken;
  const grid = $("#preview");
  const status = $("#preview-status");
  grid.innerHTML = "";

  const indices = [...selected];
  if (indices.length === 0) {
    status.textContent = "Selecciona 1 o más PDFs para previsualizar";
    return;
  }

  status.textContent = "Cargando PDFs...";
  let ok = 0;

  for (const idx of indices) {
    const e = entries[idx];
    if (!e) continue;
    try {
      const canvas = await renderToCanvas(e.nombre, 0.7);
      if (token !== previewToken) return; // selección cambió: cancelar
      canvas.className = "thumb-canvas";
      canvas.addEventListener("click", () => enlarge(e.nombre));

      const card = document.createElement("div");
      card.className = "thumb-card";
      const name = document.createElement("div");
      name.className = "thumb-name";
      name.textContent = e.nombre;
      card.append(canvas, name);
      grid.appendChild(card);
      ok++;
    } catch (err) {
      if (token !== previewToken) return;
      const errDiv = document.createElement("div");
      errDiv.className = "thumb-error";
      errDiv.textContent = `Error en ${e.nombre}: ${err}`;
      grid.appendChild(errDiv);
    }
  }

  if (token !== previewToken) return;
  status.textContent =
    ok > 0 ? `${ok} PDF(s) cargados` : "No se pudieron cargar los PDFs";
}

// Vista ampliada con zoom por rueda del ratón.
async function enlarge(nombre: string): Promise<void> {
  const overlay = $("#zoom-overlay");
  const content = $("#zoom-content");
  content.innerHTML = "Cargando...";
  overlay.classList.remove("hidden");

  try {
    let scale = 1.6;
    let canvas = await renderToCanvas(nombre, scale);
    content.innerHTML = "";
    content.appendChild(canvas);

    content.onwheel = async (ev: WheelEvent) => {
      ev.preventDefault();
      scale = Math.max(0.4, Math.min(scale * (ev.deltaY < 0 ? 1.15 : 0.87), 6));
      const fresh = await renderToCanvas(nombre, scale);
      content.innerHTML = "";
      content.appendChild(fresh);
      canvas = fresh;
    };
  } catch (err) {
    content.innerHTML = `<p style="color:#fff">Error: ${err}</p>`;
  }
}

// ---------------------------------------------------------------------------
// Acciones: añadir / eliminar / asignar
// ---------------------------------------------------------------------------
async function addPdf(): Promise<void> {
  const seleccion = await open({
    multiple: true,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!seleccion) return;
  const paths = Array.isArray(seleccion) ? seleccion : [seleccion];

  try {
    const nombres = await invoke<string[]>("add_pdfs", { paths });
    for (const nombre of nombres) {
      // Evitar duplicados en la tabla.
      if (!entries.some((e) => e.nombre === nombre)) {
        entries.push({ nombre, numero: "", comentario: "", stock: "" });
      }
    }
    renderTable();
    await saveLibrary(); // guardado automático de los PDFs nuevos
  } catch (err) {
    alert(`No se pudo añadir el PDF: ${err}`);
  }
}

async function deletePdf(): Promise<void> {
  if (selected.size === 0) {
    alert("No hay ninguna fila seleccionada.");
    return;
  }
  const nombres = [...selected].map((i) => entries[i].nombre);
  if (!confirm(`¿Eliminar ${nombres.length} PDF(s)? Esto borra el archivo.`)) return;

  try {
    entries = await invoke<PdfEntry[]>("delete_pdfs", { nombres });
    selected.clear();
    renderTable();
    renderPreview();
  } catch (err) {
    alert(`Error al eliminar: ${err}`);
  }
}

async function assignMeta(): Promise<void> {
  const numero = ($("#in-numero") as HTMLInputElement).value;
  const stock = ($("#in-stock") as HTMLInputElement).value;
  const comentario = ($("#in-comentario") as HTMLInputElement).value;

  if (selected.size === 0) {
    alert("Selecciona al menos una fila.");
    return;
  }

  for (const idx of selected) {
    if (numero) entries[idx].numero = numero;
    if (stock) entries[idx].stock = stock;
    if (comentario) entries[idx].comentario = comentario;
  }

  (["#in-numero", "#in-stock", "#in-comentario"] as const).forEach((s) => {
    ($(s) as HTMLInputElement).value = "";
  });
  renderTable();
  // Guardado automático: si algún PDF ya guardado cambia de datos, saveLibrary
  // detecta el conflicto y abre el modal preguntando cuáles sobrescribir.
  await saveLibrary();
}

// ---------------------------------------------------------------------------
// Importar / exportar
// ---------------------------------------------------------------------------
async function importLibrary(): Promise<void> {
  const path = await open({
    multiple: false,
    filters: [{ name: "JSON / SPLIB", extensions: ["json", "splib"] }],
  });
  if (!path || Array.isArray(path)) return;

  try {
    const importados = await invoke<PdfEntry[]>("import_library_file", { path });
    // Fusión en memoria: añadir solo los que no existan ya.
    for (const e of importados) {
      if (!entries.some((x) => x.nombre === e.nombre)) entries.push(e);
    }
    renderTable();
    alert(`Importados ${importados.length} elementos.`);
  } catch (err) {
    alert(`No se pudo importar: ${err}`);
  }
}

async function exportLibrary(): Promise<void> {
  const path = await save({
    filters: [{ name: "JSON", extensions: ["json"] }],
    defaultPath: "biblioteca.json",
  });
  if (!path) return;
  try {
    await invoke("export_library_file", { path, entries });
    alert("Biblioteca exportada.");
  } catch (err) {
    alert(`No se pudo exportar: ${err}`);
  }
}

// ---------------------------------------------------------------------------
// Guardado con fusión + confirmación de conflictos
// ---------------------------------------------------------------------------
async function saveLibrary(overwrite: string[] = [], confirmed = false): Promise<void> {
  try {
    const res = await invoke<SaveResult>("save_library", {
      entries,
      overwrite,
      confirmed,
    });

    if (res.status === "conflicts") {
      showConflictModal(res.conflicts);
      return;
    }

    const partes = [`${res.total} guardados`];
    if (res.nuevos) partes.push(`${res.nuevos} nuevos`);
    if (res.backup) partes.push("backup creado");
    $("#preview-status").textContent = `Guardado: ${partes.join(", ")}.`;
  } catch (err) {
    alert(`Error al guardar: ${err}`);
  }
}

function showConflictModal(conflicts: Conflict[]): void {
  const list = $("#conflict-list");
  list.innerHTML = "";

  conflicts.forEach((c) => {
    const row = document.createElement("div");
    row.className = "conflict-row";
    row.dataset.nombre = c.nombre;

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "conflict-check";

    const info = document.createElement("div");
    info.innerHTML = `
      <div class="cname">${c.nombre}</div>
      <div class="cdetail">Guardado → nº:${c.guardado.numero || "-"}, stock:${c.guardado.stock || "-"}, com:${c.guardado.comentario || "-"}</div>
      <div class="cdetail">Nuevo&nbsp;&nbsp;&nbsp;→ nº:${c.actual.numero || "-"}, stock:${c.actual.stock || "-"}, com:${c.actual.comentario || "-"}</div>
    `;

    row.append(check, info);
    list.appendChild(row);
  });

  $("#conflict-modal").classList.remove("hidden");
}

function collectOverwrites(): string[] {
  const rows = document.querySelectorAll<HTMLDivElement>(".conflict-row");
  const nombres: string[] = [];
  rows.forEach((row) => {
    const check = row.querySelector<HTMLInputElement>(".conflict-check");
    if (check?.checked) nombres.push(row.dataset.nombre!);
  });
  return nombres;
}

// ---------------------------------------------------------------------------
// Configuración / tema
// ---------------------------------------------------------------------------
async function loadAndApplySettings(): Promise<void> {
  const s = await invoke<Record<string, unknown>>("load_settings");
  applyTheme(s);
  ($("#set-tema") as HTMLSelectElement).value = (s.tema as string) ?? "claro";
  ($("#set-color") as HTMLInputElement).value = (s.color_texto as string) ?? "#000000";
  ($("#set-tamano") as HTMLInputElement).value = String(s.tamano ?? 12);
}

function applyTheme(s: Record<string, unknown>): void {
  document.body.dataset.tema = (s.tema as string) === "oscuro" ? "oscuro" : "claro";
  const color = (s.color_texto as string) || "";
  const tamano = Number(s.tamano) || 0;
  // Solo forzamos color/tamaño del usuario si están definidos.
  document.documentElement.style.setProperty("--user-text", color || "var(--text)");
  if (tamano) document.documentElement.style.setProperty("--user-size", `${tamano}pt`);
}

async function applySettingsFromModal(): Promise<void> {
  const settings = {
    tema: ($("#set-tema") as HTMLSelectElement).value,
    color_texto: ($("#set-color") as HTMLInputElement).value,
    tamano: Number(($("#set-tamano") as HTMLInputElement).value),
    fuente: "Segoe UI",
  };
  await invoke("save_settings", { settings });
  applyTheme(settings);
  $("#settings-modal").classList.add("hidden");
}

// ---------------------------------------------------------------------------
// Actualización automática (descarga firmada desde GitHub Releases)
// ---------------------------------------------------------------------------
let pendingUpdate: Update | null = null;

/** ¿Hay conexión a internet? Lo decide el backend (intento de conexión TCP). */
async function hasInternet(): Promise<boolean> {
  try {
    return await invoke<boolean>("check_internet");
  } catch {
    return false;
  }
}

/**
 * Comprueba si hay una versión nueva. En modo silencioso (al arrancar) no
 * molesta si no hay internet o no hay actualización; si `silent` es false
 * (comprobación manual) avisa del resultado.
 */
async function checkForUpdates(silent = true): Promise<void> {
  if (!(await hasInternet())) {
    if (!silent) alert("Sin conexión a internet. No se pudo comprobar si hay actualizaciones.");
    return;
  }

  try {
    const update = await check();
    if (!update) {
      if (!silent) alert("Ya tienes la última versión.");
      return;
    }
    pendingUpdate = update;
    showUpdateModal(update);
  } catch (err) {
    console.error("Error al comprobar actualizaciones:", err);
    if (!silent) alert(`No se pudo comprobar actualizaciones: ${err}`);
  }
}

function showUpdateModal(update: Update): void {
  $("#update-version").textContent = update.version;
  const notes = $("#update-notes");
  notes.textContent = update.body?.trim() || "";
  notes.style.display = update.body?.trim() ? "" : "none";

  // Reset de estado del modal.
  $("#update-progress").classList.add("hidden");
  ($("#update-bar") as HTMLElement).style.width = "0%";
  $("#update-status").textContent = "";
  ($("#update-now") as HTMLButtonElement).disabled = false;
  ($("#update-later") as HTMLButtonElement).disabled = false;

  $("#update-modal").classList.remove("hidden");
}

/** Descarga, instala y reinicia. Muestra progreso de descarga. */
async function installPendingUpdate(): Promise<void> {
  if (!pendingUpdate) return;

  ($("#update-now") as HTMLButtonElement).disabled = true;
  ($("#update-later") as HTMLButtonElement).disabled = true;
  $("#update-progress").classList.remove("hidden");
  const bar = $("#update-bar") as HTMLElement;
  const status = $("#update-status");

  let total = 0;
  let downloaded = 0;

  try {
    await pendingUpdate.downloadAndInstall((event) => {
      switch (event.event) {
        case "Started":
          total = event.data.contentLength ?? 0;
          status.textContent = "Descargando...";
          break;
        case "Progress":
          downloaded += event.data.chunkLength;
          if (total > 0) {
            const pct = Math.min(100, Math.round((downloaded / total) * 100));
            bar.style.width = `${pct}%`;
            status.textContent = `Descargando... ${pct}%`;
          }
          break;
        case "Finished":
          bar.style.width = "100%";
          status.textContent = "Instalando...";
          break;
      }
    });

    status.textContent = "Listo. Reiniciando...";
    // Guardado seguro antes de reiniciar (fusiona, no borra).
    try {
      await invoke("save_library", { entries, overwrite: [], confirmed: true });
    } catch (e) {
      console.error("Error al guardar antes de actualizar:", e);
    }
    await relaunch();
  } catch (err) {
    status.textContent = `Error al instalar: ${err}`;
    ($("#update-now") as HTMLButtonElement).disabled = false;
    ($("#update-later") as HTMLButtonElement).disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Inicialización y conexiones
// ---------------------------------------------------------------------------
async function init(): Promise<void> {
  await loadAndApplySettings();
  entries = await invoke<PdfEntry[]>("load_library");
  renderTable();

  // Botones de acción
  $("#btn-add").addEventListener("click", addPdf);
  $("#btn-delete").addEventListener("click", deletePdf);
  $("#btn-import").addEventListener("click", importLibrary);
  $("#btn-export").addEventListener("click", exportLibrary);
  $("#btn-save").addEventListener("click", () => saveLibrary());
  $("#btn-assign").addEventListener("click", assignMeta);
  $("#search").addEventListener("input", applySearch);

  // Configuración
  $("#btn-settings").addEventListener("click", () =>
    $("#settings-modal").classList.remove("hidden")
  );
  $("#set-cancel").addEventListener("click", () =>
    $("#settings-modal").classList.add("hidden")
  );
  $("#set-ok").addEventListener("click", applySettingsFromModal);
  $("#btn-check-update").addEventListener("click", () => {
    $("#settings-modal").classList.add("hidden");
    void checkForUpdates(false); // comprobación manual: avisa del resultado
  });

  // Modal de conflictos
  $("#conflict-all").addEventListener("click", () => {
    document
      .querySelectorAll<HTMLInputElement>(".conflict-check")
      .forEach((c) => (c.checked = true));
  });
  $("#conflict-none").addEventListener("click", () => {
    document
      .querySelectorAll<HTMLInputElement>(".conflict-check")
      .forEach((c) => (c.checked = false));
  });
  $("#conflict-save").addEventListener("click", () => {
    const overwrite = collectOverwrites();
    $("#conflict-modal").classList.add("hidden");
    saveLibrary(overwrite, true); // confirmed = true
  });

  // Modal de actualización
  $("#update-now").addEventListener("click", installPendingUpdate);
  $("#update-later").addEventListener("click", () =>
    $("#update-modal").classList.add("hidden")
  );

  // Cerrar vista ampliada al hacer clic en el fondo
  $("#zoom-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("#zoom-overlay")) {
      $("#zoom-overlay").classList.add("hidden");
      ($("#zoom-content")).innerHTML = "";
    }
  });

  // Guardado seguro al cerrar la ventana: fusiona sin sobrescribir nada.
  // Esto garantiza que cerrar con la tabla vacía o con menos elementos
  // NUNCA borra la librería guardada.
  const appWindow = getCurrentWindow();
  let allowClose = false;
  await appWindow.onCloseRequested(async (event) => {
    if (allowClose) return;
    event.preventDefault();
    try {
      await invoke("save_library", { entries, overwrite: [], confirmed: true });
    } catch (err) {
      console.error("Error al guardar al cerrar:", err);
    }
    allowClose = true;
    await appWindow.destroy();
  });

  // Comprobación de actualizaciones al arrancar (silenciosa, sin bloquear).
  void checkForUpdates(true);
}

// ---------------------------------------------------------------------------
// Pantalla de acceso (login) — se ejecuta antes de cargar la app
// ---------------------------------------------------------------------------
async function startAuthGate(): Promise<void> {
  // Aplica el tema guardado también a la pantalla de login.
  try {
    await loadAndApplySettings();
  } catch {
    /* sin settings todavía: se usa el tema por defecto */
  }

  const screen = $("#login-screen");
  const pass = $("#login-pass") as HTMLInputElement;
  const pass2 = $("#login-pass2") as HTMLInputElement;
  const msg = $("#login-msg");
  const errorEl = $("#login-error");
  const btn = $("#login-btn") as HTMLButtonElement;
  const fpBox = $("#login-fp");
  const fpIcon = $("#fp-icon");

  const unlock = async (): Promise<void> => {
    screen.classList.add("hidden");
    $("#app").classList.remove("app-hidden");
    await init();
  };

  // Acceso por contraseña (sin lector de huella, o como alternativa).
  const setupPasswordFlow = async (): Promise<void> => {
    fpBox.classList.add("hidden");
    pass.classList.remove("hidden");
    btn.classList.remove("hidden");
    errorEl.textContent = "";

    const isFirstTime = !(await invoke<boolean>("has_password"));
    if (isFirstTime) {
      msg.textContent = "Crea una contraseña para proteger tus datos";
      pass.placeholder = "Nueva contraseña";
      pass2.classList.remove("hidden");
      btn.textContent = "Crear contraseña";
    } else {
      msg.textContent = "Introduce tu contraseña para acceder";
      pass.placeholder = "Contraseña";
      pass2.classList.add("hidden");
      btn.textContent = "Entrar";
    }

    const attempt = async (): Promise<void> => {
      errorEl.textContent = "";
      const p = pass.value;
      if (!p) {
        errorEl.textContent = "Introduce una contraseña.";
        return;
      }
      if (isFirstTime) {
        if (p.length < 4) {
          errorEl.textContent = "Usa al menos 4 caracteres.";
          return;
        }
        if (p !== pass2.value) {
          errorEl.textContent = "Las contraseñas no coinciden.";
          return;
        }
        try {
          await invoke("set_password", { password: p });
        } catch (e) {
          errorEl.textContent = `Error: ${e}`;
          return;
        }
        await unlock();
      } else {
        let ok = false;
        try {
          ok = await invoke<boolean>("verify_password", { password: p });
        } catch (e) {
          errorEl.textContent = `Error: ${e}`;
          return;
        }
        if (!ok) {
          errorEl.textContent = "Contraseña incorrecta.";
          pass.value = "";
          pass.focus();
          return;
        }
        await unlock();
      }
    };

    btn.onclick = () => void attempt();
    pass.onkeydown = (ev) => {
      if (ev.key === "Enter") void attempt();
    };
    pass2.onkeydown = (ev) => {
      if (ev.key === "Enter") void attempt();
    };
    pass.focus();
  };

  // ¿Hay un lector de huella físico? Si no, contraseña directa (sin diálogos).
  let hasFingerprint = false;
  try {
    hasFingerprint = await invoke<boolean>("biometric_available");
  } catch {
    hasFingerprint = false;
  }

  if (!hasFingerprint) {
    await setupPasswordFlow();
    return;
  }

  // Hay lector de huella: la verificación la hace Windows Hello (pide la huella;
  // el PIN solo queda en "Más opciones"). Mantenemos la pantalla con el icono.
  pass.classList.add("hidden");
  pass2.classList.add("hidden");
  btn.classList.add("hidden");
  fpBox.classList.remove("hidden");
  msg.textContent = "Identifícate con tu huella";

  let stopped = false;
  let ocupado = false;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const MAX_INTENTOS = 3;
  let fallos = 0;

  // --- Gesto oculto: mantener Control DERECHO 5 s -> entrar con contraseña ---
  // Salida de emergencia, sin ensuciar la pantalla con botones.
  const fpHold = $("#fp-hold");
  const fpHoldBar = $("#fp-hold-bar") as HTMLElement;
  const HOLD_MS = 5000;
  let holdTimer: number | undefined;

  const cancelHold = (): void => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
    fpHold.classList.add("hidden");
    fpHoldBar.style.transition = "none";
    fpHoldBar.style.width = "0%";
  };

  const switchToPassword = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    cancelHold();
    fpIcon.onclick = null;
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    await setupPasswordFlow();
  };

  const startHold = (): void => {
    if (holdTimer !== undefined || stopped) return;
    fpHold.classList.remove("hidden");
    fpHoldBar.style.transition = "none";
    fpHoldBar.style.width = "0%";
    void fpHoldBar.offsetWidth; // reflow: reinicia la animación
    fpHoldBar.style.transition = `width ${HOLD_MS}ms linear`;
    fpHoldBar.style.width = "100%";
    holdTimer = window.setTimeout(() => {
      holdTimer = undefined;
      void switchToPassword();
    }, HOLD_MS);
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.code === "ControlRight" && !ev.repeat) startHold();
  };
  const onKeyUp = (ev: KeyboardEvent): void => {
    if (ev.code === "ControlRight") cancelHold();
  };
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);

  // Lanza Windows Hello. Se dispara al abrir y al tocar el icono de huella.
  const tryHello = async (): Promise<void> => {
    if (stopped || ocupado) return;
    ocupado = true;
    fpIcon.classList.remove("error", "success");
    errorEl.textContent = "";
    msg.textContent = "Identifícate con tu huella";
    try {
      const ok = await invoke<boolean>("biometric_verify");
      if (stopped) return;
      if (ok) {
        fpIcon.classList.add("success");
        msg.textContent = "¡Huella reconocida!";
        fpIcon.onclick = null;
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("keyup", onKeyUp);
        await sleep(650);
        await unlock();
        return;
      }
      fallos++;
      fpIcon.classList.add("error");
      if (fallos >= MAX_INTENTOS) {
        msg.textContent = "Demasiados intentos. Usa tu contraseña.";
        await sleep(1100);
        await switchToPassword();
        return;
      }
      msg.textContent = `No se completó (${fallos} de ${MAX_INTENTOS}). Toca la huella para reintentar.`;
    } catch (e) {
      if (stopped) return;
      fpIcon.classList.add("error");
      errorEl.textContent = `${e}`;
      msg.textContent = "Toca la huella para reintentar o usa la contraseña.";
    } finally {
      ocupado = false;
    }
  };

  fpIcon.style.cursor = "pointer";
  fpIcon.onclick = () => void tryHello();
  void tryHello(); // dispara Windows Hello al abrir
}

startAuthGate().catch((err) => {
  document.body.innerHTML = `<pre style="padding:20px">Error al iniciar: ${err}</pre>`;
});
