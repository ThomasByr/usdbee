use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;

pub struct AppState {
    pub omniverse_server: Mutex<String>,
}

fn get_settings_path() -> PathBuf {
    let mut dir = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    dir.push("usdbee");
    dir.push("settings_omni.txt");
    dir
}

pub fn load_omniverse_url_from_disk() -> String {
    let path = get_settings_path();
    if let Ok(content) = fs::read_to_string(&path) {
        let trimmed = content.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "http://localhost:34080".to_string()
}

fn validated_omniverse_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("Omniverse URL must not be empty".to_string());
    }
    Ok(trimmed.to_string())
}

fn save_omniverse_url_to(path: &std::path::Path, url: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
    }
    fs::write(path, url).map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

pub fn save_omniverse_url_to_disk(url: &str) -> Result<(), String> {
    save_omniverse_url_to(&get_settings_path(), url)
}

#[tauri::command]
pub fn set_omniverse_url(url: String, state: State<'_, AppState>) -> Result<(), String> {
    let clean = validated_omniverse_url(&url)?;
    // Recover a poisoned lock instead of panicking across IPC: the currently
    // stored URL is still valid data, and the caller can overwrite it.
    let mut st = state
        .omniverse_server
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    save_omniverse_url_to_disk(&clean)?;
    *st = clean;
    Ok(())
}

#[tauri::command]
pub fn get_omniverse_url(state: State<'_, AppState>) -> String {
    state
        .omniverse_server
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

pub fn resolve_omniverse_uri(uri: &str, server_url: &str) -> String {
    let trimmed = uri.trim();
    for prefix in &["omni://", "omniverse://"] {
        if let Some(stripped) = trimmed.strip_prefix(prefix) {
            let parts: Vec<&str> = stripped.splitn(2, '/').collect();
            if parts.len() == 2 {
                let path = parts[1];
                let base = server_url.trim_end_matches('/');
                return format!("{}/omni/{}", base, path);
            }
        }
    }
    uri.to_string()
}

#[cfg(test)]
mod tests {
    use super::{save_omniverse_url_to, validated_omniverse_url};

    #[test]
    fn validated_url_trims_and_rejects_empty() {
        assert_eq!(
            validated_omniverse_url(" http://localhost:34080 "),
            Ok("http://localhost:34080".to_string())
        );
        assert!(validated_omniverse_url("").is_err());
        assert!(validated_omniverse_url(" \t\n ").is_err());
    }

    #[test]
    fn save_url_writes_to_a_nested_path() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("nested").join("s.txt");

        save_omniverse_url_to(&target, "http://localhost:34080").unwrap();

        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            "http://localhost:34080"
        );
    }

    #[test]
    fn save_url_reports_write_failures() {
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("blocker");
        std::fs::write(&blocker, "not a directory").unwrap();
        let target = blocker.join("s.txt");

        assert!(save_omniverse_url_to(&target, "http://localhost:34080").is_err());
    }
}
