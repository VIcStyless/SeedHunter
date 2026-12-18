//! Finds the game, its log.txt and the folders where the mod reads its save data.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub const APP_ID: u32 = 250900;
const GAME_FOLDER: &str = "The Binding of Isaac Rebirth";
/// "My Games" folder names, newest edition first.
const MYGAMES: [&str; 2] = ["Binding of Isaac Repentance+", "Binding of Isaac Repentance"];
pub const MOD_DIR: &str = "seedhunter";

#[derive(Default, Clone)]
pub struct Resolved {
    pub game_dir: Option<PathBuf>,
    pub log_path: Option<PathBuf>,
}

fn steam_roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;
        if let Ok(k) = RegKey::predef(HKEY_CURRENT_USER).open_subkey("Software\\Valve\\Steam") {
            if let Ok(p) = k.get_value::<String, _>("SteamPath") {
                out.push(PathBuf::from(p.replace('/', "\\")));
            }
        }
        for key in ["SOFTWARE\\WOW6432Node\\Valve\\Steam", "SOFTWARE\\Valve\\Steam"] {
            if let Ok(k) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(key) {
                if let Ok(p) = k.get_value::<String, _>("InstallPath") {
                    out.push(PathBuf::from(p));
                }
            }
        }
        for var in ["ProgramFiles(x86)", "ProgramFiles"] {
            if let Ok(p) = std::env::var(var) {
                out.push(Path::new(&p).join("Steam"));
            }
        }
    }
    #[cfg(not(windows))]
    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".steam/steam",
            ".steam/root",
            ".local/share/Steam",
            ".var/app/com.valvesoftware.Steam/.local/share/Steam",
            ".var/app/com.valvesoftware.Steam/data/Steam",
            "snap/steam/common/.local/share/Steam",
        ] {
            out.push(home.join(rel));
        }
    }
    dedupe(out.into_iter().filter(|p| p.is_dir()).collect())
}

fn dedupe(list: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = Vec::<PathBuf>::new();
    let mut out = Vec::new();
    for p in list {
        let c = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
        if !seen.contains(&c) {
            seen.push(c);
            out.push(p);
        }
    }
    out
}

/// Every Steam library folder listed in libraryfolders.vdf, plus the roots.
pub fn libraries() -> Vec<PathBuf> {
    let mut libs = Vec::new();
    for root in steam_roots() {
        libs.push(root.clone());
        for vdf in [root.join("steamapps/libraryfolders.vdf"), root.join("config/libraryfolders.vdf")] {
            if let Ok(text) = std::fs::read_to_string(&vdf) {
                libs.extend(parse_vdf_paths(&text));
            }
        }
    }
    dedupe(libs.into_iter().filter(|p| p.is_dir()).collect())
}

/// Reads `"path"  "..."` entries out of a libraryfolders.vdf file.
pub fn parse_vdf_paths(text: &str) -> Vec<PathBuf> {
    text.lines()
        .filter_map(|line| {
            let t = line.trim();
            if !t.starts_with("\"path\"") {
                return None;
            }
            let rest = t["\"path\"".len()..].trim();
            let inner = rest.strip_prefix('"')?.strip_suffix('"')?;
            Some(PathBuf::from(inner.replace("\\\\", "\\")))
        })
        .collect()
}

pub fn detect_game_dir() -> Option<PathBuf> {
    libraries()
        .into_iter()
        .map(|l| l.join("steamapps/common").join(GAME_FOLDER))
        .find(|p| p.join("resources").is_dir() || p.join("isaac-ng.exe").is_file())
}

/// Possible log.txt locations, most likely first.
pub fn log_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        let mut docs: Vec<PathBuf> = dirs::document_dir().into_iter().collect();
        if let Some(home) = dirs::home_dir() {
            docs.push(home.join("Documents"));
            docs.push(home.join("OneDrive").join("Documents"));
        }
        for d in dedupe(docs) {
            for name in MYGAMES {
                out.push(d.join("My Games").join(name).join("log.txt"));
            }
        }
    }
    #[cfg(not(windows))]
    for lib in libraries() {
        let docs = lib
            .join("steamapps/compatdata")
            .join(APP_ID.to_string())
            .join("pfx/drive_c/users/steamuser/Documents/My Games");
        for name in MYGAMES {
            out.push(docs.join(name).join("log.txt"));
        }
    }
    out
}

fn modified(p: &Path) -> Option<SystemTime> {
    std::fs::metadata(p).and_then(|m| m.modified()).ok()
}

pub fn detect_log() -> Option<PathBuf> {
    let cands = log_candidates();
    let newest = cands
        .iter()
        .filter_map(|p| modified(p).map(|t| (t, p.clone())))
        .max_by_key(|(t, _)| *t)
        .map(|(_, p)| p);
    // Not created yet: point at where Repentance+ will write it.
    newest.or_else(|| cands.into_iter().next())
}

/// Folders the mod may read `saveN.dat` from. The first always exists once
/// the game folder is known; the others only when the game already made them.
pub fn data_dirs(r: &Resolved) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(g) = &r.game_dir {
        out.push(g.join("data").join(MOD_DIR));
    }
    if let Some(log) = &r.log_path {
        if let Some(dir) = log.parent() {
            let d = dir.join("data").join(MOD_DIR);
            if d.is_dir() {
                out.push(d);
            }
        }
    }
    out
}

pub fn mod_dir(r: &Resolved) -> Option<PathBuf> {
    r.game_dir.as_ref().map(|g| g.join("mods").join(MOD_DIR))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_vdf_paths() {
        let vdf = r#""libraryfolders"
{
	"0"
	{
		"path"		"C:\\Program Files (x86)\\Steam"
		"label"		""
	}
	"1"
	{
		"path"		"/mnt/games/SteamLibrary"
	}
}"#;
        let p = parse_vdf_paths(vdf);
        assert_eq!(p, vec![PathBuf::from("C:\\Program Files (x86)\\Steam"), PathBuf::from("/mnt/games/SteamLibrary")]);
    }
}
