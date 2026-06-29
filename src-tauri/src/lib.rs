use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

// ---------------------------------------------------------------------------
// Modelo de datos
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PdfEntry {
    #[serde(default)]
    nombre: String,
    #[serde(default)]
    numero: String,
    #[serde(default)]
    comentario: String,
    #[serde(default)]
    stock: String,
}

impl PdfEntry {
    /// Compara solo los metadatos (no el nombre, que es la clave).
    fn metadata_equal(&self, other: &PdfEntry) -> bool {
        self.numero == other.numero
            && self.comentario == other.comentario
            && self.stock == other.stock
    }
}

/// Conflicto de guardado: un PDF que ya existe en disco pero cuyos
/// metadatos han cambiado respecto a lo guardado.
#[derive(Debug, Serialize)]
struct Conflict {
    nombre: String,
    guardado: PdfEntry,
    actual: PdfEntry,
}

#[derive(Debug, Serialize)]
struct SaveResult {
    /// "saved" | "conflicts"
    status: String,
    /// Total de entradas en el archivo tras el guardado.
    total: usize,
    /// Entradas nuevas añadidas al final.
    nuevos: usize,
    /// Entradas que ya existían y se conservaron.
    conservados: usize,
    /// Conflictos pendientes de confirmación (cuando status == "conflicts").
    conflicts: Vec<Conflict>,
    /// Ruta del backup creado, si lo hubo.
    backup: Option<String>,
}

// ---------------------------------------------------------------------------
// Rutas dentro del directorio de datos de la app
// ---------------------------------------------------------------------------

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn pdfs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_dir(app)?.join("pdfs");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn library_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("datos_guardados.json"))
}

fn settings_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("settings.json"))
}

fn ensure_pdf_ext(nombre: &str) -> String {
    if nombre.to_lowercase().ends_with(".pdf") {
        nombre.to_string()
    } else {
        format!("{nombre}.pdf")
    }
}

// ---------------------------------------------------------------------------
// Lectura / backup de la librería
// ---------------------------------------------------------------------------

fn read_library(app: &AppHandle) -> Result<Vec<PdfEntry>, String> {
    let path = library_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    if content.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&content).map_err(|e| format!("JSON inválido en la librería: {e}"))
}

/// Hace una copia con marca de tiempo del archivo de la librería actual.
/// No hace nada si el archivo no existe o está vacío (no hay nada que proteger).
fn backup_library(app: &AppHandle) -> Result<Option<String>, String> {
    let path = library_path(app)?;
    if !path.exists() {
        return Ok(None);
    }
    let meta = fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.len() == 0 {
        return Ok(None);
    }

    let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
    let backup_dir = data_dir(app)?.join("backups");
    fs::create_dir_all(&backup_dir).map_err(|e| e.to_string())?;
    let backup_path = backup_dir.join(format!("datos_guardados_{stamp}.json"));
    fs::copy(&path, &backup_path).map_err(|e| e.to_string())?;
    Ok(Some(backup_path.to_string_lossy().to_string()))
}

fn write_library(app: &AppHandle, entries: &[PdfEntry]) -> Result<(), String> {
    let json = serde_json::to_string_pretty(entries).map_err(|e| e.to_string())?;
    fs::write(library_path(app)?, json).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Comandos: librería
// ---------------------------------------------------------------------------

#[tauri::command]
fn load_library(app: AppHandle) -> Result<Vec<PdfEntry>, String> {
    read_library(&app)
}

/// Guarda la librería **fusionando** con lo ya guardado en lugar de
/// sobrescribir. Esta es la garantía pedida: cerrar con la tabla vacía o
/// con menos elementos NUNCA borra lo guardado.
///
/// - Las entradas nuevas (nombre que no existía) se añaden al final.
/// - Las entradas existentes se conservan siempre.
/// - Si una entrada existe pero sus metadatos cambiaron, es un *conflicto*:
///   solo se sobrescribe si su nombre está en `overwrite`.
/// - Si hay conflictos y `confirmed == false`, no se escribe nada y se
///   devuelven los conflictos para que el frontend pida confirmación.
#[tauri::command]
fn save_library(
    app: AppHandle,
    entries: Vec<PdfEntry>,
    overwrite: Vec<String>,
    confirmed: bool,
) -> Result<SaveResult, String> {
    let existing = read_library(&app)?;

    // 1. Detectar todos los conflictos (metadatos cambiados de PDFs ya guardados).
    let mut conflicts: Vec<Conflict> = Vec::new();
    for cur in &entries {
        if let Some(old) = existing.iter().find(|e| e.nombre == cur.nombre) {
            if !old.metadata_equal(cur) {
                conflicts.push(Conflict {
                    nombre: cur.nombre.clone(),
                    guardado: old.clone(),
                    actual: cur.clone(),
                });
            }
        }
    }

    // 2. Si hay conflictos sin confirmar, devolvemos para pedir confirmación.
    if !conflicts.is_empty() && !confirmed {
        return Ok(SaveResult {
            status: "conflicts".into(),
            total: existing.len(),
            nuevos: 0,
            conservados: existing.len(),
            conflicts,
            backup: None,
        });
    }

    // 3. Backup antes de tocar nada.
    let backup = backup_library(&app)?;

    // 4. Fusión: partimos de lo guardado y aplicamos lo actual.
    let mut merged = existing.clone();
    let mut nuevos = 0usize;
    for cur in &entries {
        match merged.iter().position(|e| e.nombre == cur.nombre) {
            Some(pos) => {
                // Existe: solo sobrescribimos metadatos si fue autorizado.
                if overwrite.contains(&cur.nombre) {
                    merged[pos] = cur.clone();
                }
            }
            None => {
                // Nuevo: al final, como pidió el usuario.
                merged.push(cur.clone());
                nuevos += 1;
            }
        }
    }

    write_library(&app, &merged)?;

    Ok(SaveResult {
        status: "saved".into(),
        total: merged.len(),
        nuevos,
        conservados: merged.len() - nuevos,
        conflicts: Vec::new(),
        backup,
    })
}

/// Borrado explícito: elimina el archivo físico y quita la entrada de la
/// librería guardada. Es una acción intencionada, así que sí persiste.
#[tauri::command]
fn delete_pdfs(app: AppHandle, nombres: Vec<String>) -> Result<Vec<PdfEntry>, String> {
    let _ = backup_library(&app)?;

    let pdir = pdfs_dir(&app)?;
    for nombre in &nombres {
        let fpath = pdir.join(ensure_pdf_ext(nombre));
        if fpath.exists() {
            let _ = fs::remove_file(&fpath);
        }
    }

    let mut lib = read_library(&app)?;
    lib.retain(|e| !nombres.contains(&e.nombre));
    write_library(&app, &lib)?;
    Ok(lib)
}

// ---------------------------------------------------------------------------
// Comandos: archivos PDF
// ---------------------------------------------------------------------------

/// Copia los PDFs seleccionados a la carpeta interna `pdfs/` y devuelve sus
/// nombres de archivo (base).
#[tauri::command]
fn add_pdfs(app: AppHandle, paths: Vec<String>) -> Result<Vec<String>, String> {
    let pdir = pdfs_dir(&app)?;
    let mut nombres = Vec::new();

    for p in paths {
        let src = PathBuf::from(&p);
        let nombre = src
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .ok_or_else(|| format!("Ruta inválida: {p}"))?;
        let nombre = ensure_pdf_ext(&nombre);
        let dest = pdir.join(&nombre);

        if src != dest {
            fs::copy(&src, &dest).map_err(|e| format!("No se pudo copiar {nombre}: {e}"))?;
        }
        nombres.push(nombre);
    }

    Ok(nombres)
}

/// Devuelve los bytes de un PDF para que pdf.js lo renderice en el frontend.
#[tauri::command]
fn read_pdf(app: AppHandle, nombre: String) -> Result<Vec<u8>, String> {
    let path = pdfs_dir(&app)?.join(ensure_pdf_ext(&nombre));
    if !path.exists() {
        return Err(format!("No encontrado: {}", ensure_pdf_ext(&nombre)));
    }
    fs::read(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn pdf_exists(app: AppHandle, nombre: String) -> Result<bool, String> {
    Ok(pdfs_dir(&app)?.join(ensure_pdf_ext(&nombre)).exists())
}

// ---------------------------------------------------------------------------
// Comandos: importar / exportar
// ---------------------------------------------------------------------------

#[tauri::command]
fn import_library_file(path: String) -> Result<Vec<PdfEntry>, String> {
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&content).map_err(|e| format!("JSON inválido: {e}"))
}

#[tauri::command]
fn export_library_file(path: String, entries: Vec<PdfEntry>) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
    fs::write(&path, json).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Comandos: configuración
// ---------------------------------------------------------------------------

#[tauri::command]
fn load_settings(app: AppHandle) -> Result<serde_json::Value, String> {
    let path = settings_file(&app)?;
    if !path.exists() {
        return Ok(serde_json::json!({
            "tema": "claro",
            "color_texto": "#000000",
            "fuente": "Segoe UI",
            "tamano": 12
        }));
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&content).map_err(|e| format!("JSON inválido en settings: {e}"))
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: serde_json::Value) -> Result<(), String> {
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(settings_file(&app)?, json).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Comandos: autenticación (contraseña de acceso)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
struct Auth {
    salt: String,
    hash: String,
}

fn auth_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("auth.json"))
}

/// Hash de la contraseña: SHA-256 de (salt + contraseña), en hexadecimal.
fn hash_password(password: &str, salt: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(salt.as_bytes());
    hasher.update(password.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// ¿Hay ya una contraseña configurada en este equipo?
#[tauri::command]
fn has_password(app: AppHandle) -> Result<bool, String> {
    Ok(auth_file(&app)?.exists())
}

/// Crea/restablece la contraseña de acceso. Guarda solo el hash con sal,
/// nunca la contraseña en claro.
#[tauri::command]
fn set_password(app: AppHandle, password: String) -> Result<(), String> {
    if password.trim().is_empty() {
        return Err("La contraseña no puede estar vacía.".into());
    }
    // Sal aleatoria de 16 bytes (hex).
    let mut salt_bytes = [0u8; 16];
    getrandom::getrandom(&mut salt_bytes).map_err(|e| e.to_string())?;
    let salt: String = salt_bytes.iter().map(|b| format!("{b:02x}")).collect();

    let auth = Auth {
        hash: hash_password(&password, &salt),
        salt,
    };
    let json = serde_json::to_string_pretty(&auth).map_err(|e| e.to_string())?;
    fs::write(auth_file(&app)?, json).map_err(|e| e.to_string())
}

/// Comprueba si la contraseña dada coincide con la guardada.
#[tauri::command]
fn verify_password(app: AppHandle, password: String) -> Result<bool, String> {
    let path = auth_file(&app)?;
    if !path.exists() {
        return Ok(false);
    }
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let auth: Auth =
        serde_json::from_str(&content).map_err(|e| format!("auth.json inválido: {e}"))?;
    Ok(hash_password(&password, &auth.salt) == auth.hash)
}

// ---------------------------------------------------------------------------
// Comandos: huella dactilar (enfoque mixto WinBio + Windows Hello)
//   - biometric_available: WinBio detecta el LECTOR físico.
//   - biometric_verify: Windows Hello hace la verificación real (la captura
//     propia de WinBio no funciona en sensores seguros).
// ---------------------------------------------------------------------------

// Tipo de factor biométrico = huella dactilar (para WinBio).
#[cfg(windows)]
const WINBIO_TYPE_FINGERPRINT: u32 = 0x0000_0008;

/// Inicializa COM en MTA en el hilo actual. En MTA, esperar una operación WinRT
/// con `.get()` bloquea sin colgarse (en el hilo principal STA daría deadlock).
#[cfg(windows)]
fn init_mta() {
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

/// ¿Hay un LECTOR DE HUELLA físico en este equipo? Detecta el sensor de huella
/// en concreto (NO el PIN de Windows Hello). Si es `false`, la app va directa a
/// la contraseña sin mostrar ningún diálogo de Windows.
#[cfg(windows)]
#[tauri::command]
async fn biometric_available() -> bool {
    tauri::async_runtime::spawn_blocking(|| {
        use windows::Win32::Devices::BiometricFramework::{
            WinBioEnumBiometricUnits, WinBioFree, WINBIO_UNIT_SCHEMA,
        };
        unsafe {
            let mut units: *mut WINBIO_UNIT_SCHEMA = std::ptr::null_mut();
            let mut count: usize = 0;
            let ok = WinBioEnumBiometricUnits(
                WINBIO_TYPE_FINGERPRINT,
                &mut units as *mut *mut WINBIO_UNIT_SCHEMA,
                &mut count as *mut usize,
            )
            .is_ok();
            if !units.is_null() {
                let _ = WinBioFree(units as *const core::ffi::c_void);
            }
            ok && count > 0
        }
    })
    .await
    .unwrap_or(false)
}

/// Pide la huella mediante Windows Hello (anclado a la ventana de la app) y
/// devuelve `true` si se verificó. El diálogo de Hello en un equipo con lector
/// pide la huella como método principal (el PIN queda en "Más opciones").
/// Se ejecuta en un hilo MTA para no congelar la interfaz.
#[cfg(windows)]
#[tauri::command]
async fn biometric_verify(window: tauri::WebviewWindow) -> Result<bool, String> {
    let raw = window.hwnd().map_err(|e| e.to_string())?;
    let hwnd_val = raw.0 as isize;

    tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        use windows::core::HSTRING;
        use windows::Foundation::IAsyncOperation;
        use windows::Security::Credentials::UI::{
            UserConsentVerificationResult, UserConsentVerifier,
        };
        use windows::Win32::Foundation::HWND;
        use windows::Win32::System::WinRT::IUserConsentVerifierInterop;

        init_mta();
        let hwnd = HWND(hwnd_val as _);

        let interop: IUserConsentVerifierInterop =
            windows::core::factory::<UserConsentVerifier, IUserConsentVerifierInterop>()
                .map_err(|e| e.to_string())?;
        let message = HSTRING::from("Pon tu huella para abrir el Gestor de PDFs");

        let op: IAsyncOperation<UserConsentVerificationResult> =
            unsafe { interop.RequestVerificationForWindowAsync(hwnd, &message) }
                .map_err(|e| e.to_string())?;
        let result = op.get().map_err(|e| e.to_string())?;
        Ok(result == UserConsentVerificationResult::Verified)
    })
    .await
    .map_err(|e| e.to_string())?
}

// Fuera de Windows no hay lector de huella: la app usará contraseña.
#[cfg(not(windows))]
#[tauri::command]
async fn biometric_available() -> bool {
    false
}

#[cfg(not(windows))]
#[tauri::command]
async fn biometric_verify(_window: tauri::WebviewWindow) -> Result<bool, String> {
    Ok(false)
}

// ---------------------------------------------------------------------------
// Comandos: conexión a internet
// ---------------------------------------------------------------------------

/// Comprueba si hay conexión a internet intentando abrir una conexión TCP
/// al host de actualizaciones (GitHub) en el puerto HTTPS. No descarga nada;
/// solo confirma que se puede llegar a la red. Devuelve `false` (sin error)
/// cuando no hay conexión, para que el frontend pueda decidir en silencio.
#[tauri::command]
fn check_internet() -> bool {
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Duration;

    // Resolución DNS + intento de conexión con tiempo de espera corto.
    let addrs = match ("github.com", 443).to_socket_addrs() {
        Ok(a) => a,
        Err(_) => return false,
    };
    for addr in addrs {
        if TcpStream::connect_timeout(&addr, Duration::from_secs(4)).is_ok() {
            return true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());

    // Los plugins de actualización y reinicio solo existen en escritorio.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init());
    }

    builder
        .invoke_handler(tauri::generate_handler![
            load_library,
            save_library,
            delete_pdfs,
            add_pdfs,
            read_pdf,
            pdf_exists,
            import_library_file,
            export_library_file,
            load_settings,
            save_settings,
            check_internet,
            has_password,
            set_password,
            verify_password,
            biometric_available,
            biometric_verify,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar la aplicación Tauri");
}
