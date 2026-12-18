// SeedHunter desktop: Tauri shell around the shared web UI. Rust tails the
// game's log.txt, stores the seeds the mod reports and writes commands into
// the mod's save data.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod paths;
mod store;

use paths::Resolved;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::Store;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

const MOD_MAIN: &str = include_str!("../../web/mod/seedhunter/main.lua");
const MOD_META: &str = include_str!("../../web/mod/seedhunter/metadata.xml");

#[derive(Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Settings {
    game_dir: Option<PathBuf>,
    log_path: Option<PathBuf>,
}

struct Shared {
    settings: Mutex<Settings>,
    resolved: Mutex<Resolved>,
    store: Mutex<Store>,
    log: Mutex<LogStatus>,
    config_dir: PathBuf,
}

#[derive(Default, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct LogStatus {
    found: bool,
    live: bool,
    path: Option<String>,
    size: u64,
}

#[derive(Serialize, Clone)]
struct LinesEvent {
    lines: Vec<String>,
    replay: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PathsInfo {
    game_dir: Option<String>,
    game_dir_override: Option<String>,
    log_path: Option<String>,
    log_path_override: Option<String>,
    data_dirs: Vec<String>,
    mod_installed: bool,
    db_dir: String,
}

type S<'a> = State<'a, Arc<Shared>>;

fn s(p: &Option<PathBuf>) -> Option<String> {
    p.as_ref().map(|p| p.to_string_lossy().into_owned())
}

fn resolve(set: &Settings) -> Resolved {
    Resolved {
        game_dir: set.game_dir.clone().or_else(paths::detect_game_dir),
        log_path: set.log_path.clone().or_else(paths::detect_log),
    }
}

impl Shared {
    fn save_settings(&self) {
        let set = self.settings.lock().unwrap().clone();
        let _ = fs::create_dir_all(&self.config_dir);
        let _ = fs::write(self.config_dir.join("settings.json"), serde_json::to_string_pretty(&set).unwrap());
    }

    fn paths_info(&self) -> PathsInfo {
        let r = self.resolved.lock().unwrap().clone();
        let set = self.settings.lock().unwrap().clone();
        PathsInfo {
            game_dir: s(&r.game_dir),
            game_dir_override: s(&set.game_dir),
            log_path: s(&r.log_path),
            log_path_override: s(&set.log_path),
            data_dirs: paths::data_dirs(&r).iter().map(|p| p.to_string_lossy().into_owned()).collect(),
            mod_installed: paths::mod_dir(&r).map(|d| d.join("main.lua").is_file()).unwrap_or(false),
            db_dir: self.store.lock().unwrap().dir().to_string_lossy().into_owned(),
        }
    }
}

/* --------------------------------------------------------------------- */
/* log tailer                                                            */
/* --------------------------------------------------------------------- */

fn tail_loop(app: AppHandle, shared: Arc<Shared>) {
    let mut current: Option<PathBuf> = None;
    let mut offset: u64 = 0;
    let mut rest = String::new();
    let mut first_read = true;
    let mut ticks: u32 = 0;
    loop {
        ticks = ticks.wrapping_add(1);
        // Re-detect every ~10 s while nothing has been found (game not run yet).
        if ticks % 33 == 0 {
            let no_override = shared.settings.lock().unwrap().log_path.is_none();
            let exists = current.as_ref().map(|p| p.is_file()).unwrap_or(false);
            if no_override && !exists {
                if let Some(p) = paths::detect_log() {
                    shared.resolved.lock().unwrap().log_path = Some(p);
                }
            }
        }
        let want = shared.resolved.lock().unwrap().log_path.clone();
        if want != current {
            current = want.clone();
            offset = 0;
            rest.clear();
            first_read = true;
        }

        let mut status = LogStatus { path: s(&current), ..Default::default() };
        if let Some(path) = &current {
            if let Ok(mut f) = File::open(path) {
                let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                status.found = true;
                status.live = true;
                status.size = len;
                if len < offset {
                    // The game truncates log.txt on every launch.
                    offset = 0;
                    rest.clear();
                }
                if len > offset && f.seek(SeekFrom::Start(offset)).is_ok() {
                    let mut buf = Vec::with_capacity((len - offset).min(64 << 20) as usize);
                    if f.take(len - offset).read_to_end(&mut buf).is_ok() {
                        offset += buf.len() as u64;
                        rest.push_str(&String::from_utf8_lossy(&buf));
                        let cut = rest.rfind('\n').map(|i| i + 1).unwrap_or(0);
                        let complete: String = rest.drain(..cut).collect();
                        let lines = extract(&complete);
                        if !lines.is_empty() {
                            {
                                let mut st = shared.store.lock().unwrap();
                                for l in &lines {
                                    match l.as_bytes()[0] {
                                        b'R' => {
                                            st.add_record(&l[1..]);
                                        }
                                        b'C' => st.add_catalog_chunk(&l[1..]),
                                        _ => {}
                                    }
                                }
                                let _ = st.flush();
                            }
                            for chunk in lines.chunks(500) {
                                let _ = app.emit("sh-lines", LinesEvent { lines: chunk.to_vec(), replay: first_read });
                            }
                        }
                    }
                }
                first_read = false;
            }
        }
        {
            let mut last = shared.log.lock().unwrap();
            if *last != status {
                *last = status.clone();
                let _ = app.emit("sh-log", status);
            }
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

/// Payloads of every `[SH]` line (the text after the tag).
fn extract(text: &str) -> Vec<String> {
    text.lines()
        .filter_map(|l| l.find("[SH]").map(|at| l[at + 4..].trim_end().to_string()))
        .filter(|l| !l.is_empty())
        .collect()
}

/* --------------------------------------------------------------------- */
/* commands                                                              */
/* --------------------------------------------------------------------- */

#[tauri::command]
fn boot(state: S) -> Value {
    let st = state.store.lock().unwrap();
    json!({
        "records": st.records_text(),
        "catalog": st.catalog_value(),
        "log": state.log.lock().unwrap().clone(),
    })
}

#[tauri::command]
fn get_paths(state: S) -> PathsInfo {
    state.paths_info()
}

#[tauri::command]
fn set_paths(state: S, game_dir: Option<String>, log_path: Option<String>) -> PathsInfo {
    {
        let mut set = state.settings.lock().unwrap();
        set.game_dir = game_dir.filter(|s| !s.is_empty()).map(PathBuf::from);
        set.log_path = log_path.filter(|s| !s.is_empty()).map(PathBuf::from);
        *state.resolved.lock().unwrap() = resolve(&set);
    }
    state.save_settings();
    state.paths_info()
}

#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("Carpeta de The Binding of Isaac Rebirth")
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
async fn pick_log(app: AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("log.txt del juego")
        .add_filter("log.txt", &["txt"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn send_command(state: S, config: Value) -> Result<Value, String> {
    let r = state.resolved.lock().unwrap().clone();
    let text = config.to_string();
    let mut written = Vec::new();
    let mut errors = Vec::new();
    for dir in paths::data_dirs(&r) {
        if let Err(e) = fs::create_dir_all(&dir) {
            errors.push(format!("{}: {e}", dir.display()));
            continue;
        }
        for slot in 1..=3 {
            let p = dir.join(format!("save{slot}.dat"));
            match fs::write(&p, &text) {
                Ok(()) => written.push(p.to_string_lossy().into_owned()),
                Err(e) => errors.push(format!("{}: {e}", p.display())),
            }
        }
    }
    if written.is_empty() && !errors.is_empty() {
        return Err(errors.join("; "));
    }
    Ok(json!({ "written": written, "via": "fs" }))
}

#[tauri::command]
fn install_mod(state: S) -> Result<String, String> {
    let r = state.resolved.lock().unwrap().clone();
    let dir = paths::mod_dir(&r).ok_or("No se encuentra la carpeta del juego")?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("main.lua"), MOD_MAIN).map_err(|e| e.to_string())?;
    fs::write(dir.join("metadata.xml"), MOD_META).map_err(|e| e.to_string())?;
    // A disable.it left behind would keep the mod off.
    let _ = fs::remove_file(dir.join("disable.it"));
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn launch_game() -> Result<(), String> {
    tauri_plugin_opener::open_url(format!("steam://rungameid/{}", paths::APP_ID), None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn open_data_dir(state: S) -> Result<(), String> {
    let dir = state.store.lock().unwrap().dir().clone();
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_db(state: S) -> Result<(), String> {
    state.store.lock().unwrap().clear().map_err(|e| e.to_string())
}

#[tauri::command]
async fn export_db(app: AppHandle, text: String) -> Result<Option<String>, String> {
    let Some(path) = app
        .dialog()
        .file()
        .set_title("Exportar semillas")
        .set_file_name("seedhunter-semillas.jsonl")
        .add_filter("JSON Lines", &["jsonl"])
        .blocking_save_file()
        .and_then(|p| p.into_path().ok())
    else {
        return Ok(None);
    };
    fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
async fn import_db(app: AppHandle, state: S<'_>) -> Result<Option<String>, String> {
    let Some(path) = app
        .dialog()
        .file()
        .set_title("Importar semillas (.jsonl o log.txt)")
        .add_filter("Semillas", &["jsonl", "json", "txt", "log"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok())
    else {
        return Ok(None);
    };
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    state.store.lock().unwrap().import(&text);
    Ok(Some(text))
}

#[tauri::command]
fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let config_dir = app.path().app_config_dir()?;
            let settings: Settings = fs::read_to_string(config_dir.join("settings.json"))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or_default();
            let resolved = resolve(&settings);
            let shared = Arc::new(Shared {
                settings: Mutex::new(settings),
                resolved: Mutex::new(resolved),
                store: Mutex::new(Store::open(data_dir)),
                log: Mutex::new(LogStatus::default()),
                config_dir,
            });
            app.manage(shared.clone());
            let handle = app.handle().clone();
            std::thread::Builder::new().name("log-tail".into()).spawn(move || tail_loop(handle, shared))?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            boot,
            get_paths,
            set_paths,
            pick_folder,
            pick_log,
            send_command,
            install_mod,
            launch_game,
            open_data_dir,
            clear_db,
            export_db,
            import_db,
            copy_text
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar SeedHunter");
}

#[cfg(test)]
mod tests {
    use super::extract;

    #[test]
    fn extracts_tagged_lines() {
        let log = "[INFO] - Lua Debug: [SH]R{\"s\":\"X\"}\r\n[INFO] - Lua is resetting!\n[INFO] - Lua Debug: [SH]H{}\n";
        assert_eq!(extract(log), vec!["R{\"s\":\"X\"}".to_string(), "H{}".to_string()]);
    }
}
