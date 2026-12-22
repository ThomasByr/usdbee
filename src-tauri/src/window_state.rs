// Normal-bounds window state: restore after the window is shown, track only
// while neither minimized, maximized nor fullscreen, and migrate the legacy
// prev_x/prev_y fields the old plugin wrote.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Window, WindowEvent,
};

const STATE_FILE: &str = ".window-state.json";
const MAIN_LABEL: &str = "main";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct SavedWindowState {
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub x: i32,
    #[serde(default)]
    pub y: i32,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub fullscreen: bool,
    // Legacy plugin fields, read only to migrate a maximized/fullscreen state.
    #[serde(default, skip_serializing)]
    prev_x: Option<i32>,
    #[serde(default, skip_serializing)]
    prev_y: Option<i32>,
}

impl SavedWindowState {
    fn clear_legacy(&mut self) {
        self.prev_x = None;
        self.prev_y = None;
    }

    // Adjusts a deserialized state to the current shape. False means unusable.
    fn normalize(&mut self) -> bool {
        if self.width == 0 || self.height == 0 {
            return false;
        }
        if self.maximized || self.fullscreen {
            if let (Some(prev_x), Some(prev_y)) = (self.prev_x, self.prev_y) {
                self.x = prev_x;
                self.y = prev_y;
            }
        }
        self.clear_legacy();
        true
    }
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct StateFile {
    #[serde(default)]
    main: SavedWindowState,
}

fn read_state(path: &Path) -> Option<SavedWindowState> {
    let bytes = fs::read(path).ok()?;
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let file: StateFile = serde_json::from_slice(bytes).ok()?;
    let mut state = file.main;
    state.normalize().then_some(state)
}

fn write_state(path: &Path, state: &SavedWindowState) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(&StateFile {
        main: state.clone(),
    })
    .map_err(|e| format!("Failed to encode the window state: {e}"))?;
    fs::write(path, json).map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to resolve the config directory: {e}"))?;
    Ok(dir.join(STATE_FILE))
}

struct Store {
    normal: SavedWindowState,
    tracking: bool,
    pending_position: Option<(i32, i32)>,
    pending_size: Option<(u32, u32)>,
}

pub struct WindowStateStore(Mutex<Store>);

impl WindowStateStore {
    pub fn load(app: &AppHandle) -> Self {
        let normal = state_path(app)
            .ok()
            .and_then(|path| read_state(&path))
            .unwrap_or_default();
        Self(Mutex::new(Store {
            normal,
            tracking: false,
            pending_position: None,
            pending_size: None,
        }))
    }
}

fn lock_store(store: &WindowStateStore) -> std::sync::MutexGuard<'_, Store> {
    store.0.lock().unwrap_or_else(|e| e.into_inner())
}

// Center-inside test against every monitor's position and size.
pub(crate) fn position_on_monitors(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    monitors: &[(i32, i32, u32, u32)],
) -> bool {
    let center_x = x as i64 + width as i64 / 2;
    let center_y = y as i64 + height as i64 / 2;
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let left = mx as i64;
        let top = my as i64;
        center_x >= left
            && center_x < left + mw as i64
            && center_y >= top
            && center_y < top + mh as i64
    })
}

fn restore_step(action: &str, result: tauri::Result<()>) {
    if let Err(error) = result {
        // Window managers may not support every operation (e.g. positioning on Wayland).
        eprintln!("usdbee: failed to {action}: {error}");
    }
}

pub fn restore_and_show(window: &WebviewWindow) -> Result<(), String> {
    // Show first: hidden-window frame metrics are wrong on scaled displays.
    window
        .show()
        .map_err(|e| format!("Failed to show the main window: {e}"))?;

    let Some(store) = window.try_state::<WindowStateStore>() else {
        eprintln!("usdbee: window state store is not initialized; skipping restore");
        return Ok(());
    };
    let mut saved = lock_store(&store).normal.clone();
    let has_saved = saved.width > 0 && saved.height > 0;

    if has_saved {
        let monitors: Vec<(i32, i32, u32, u32)> = window
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .map(|m| {
                (
                    m.position().x,
                    m.position().y,
                    m.size().width,
                    m.size().height,
                )
            })
            .collect();
        let position_ok =
            position_on_monitors(saved.x, saved.y, saved.width, saved.height, &monitors);
        if position_ok {
            restore_step(
                "restore the window position",
                window.set_position(PhysicalPosition::new(saved.x, saved.y)),
            );
        }
        restore_step(
            "restore the window size",
            window.set_size(PhysicalSize::new(saved.width, saved.height)),
        );
        if !position_ok {
            // Keep the normal position consistent with where the OS placed the
            // window before maximizing/fullscreen.
            if let Ok(pos) = window.outer_position() {
                saved.x = pos.x;
                saved.y = pos.y;
            }
        }
        if saved.fullscreen {
            restore_step("restore fullscreen", window.set_fullscreen(true));
        } else if saved.maximized {
            restore_step("restore maximized", window.maximize());
        }
    } else {
        refresh_from_window(window, &mut saved);
    }

    let mut store = lock_store(&store);
    store.normal = saved;
    store.tracking = true;
    store.pending_position = None;
    store.pending_size = None;
    Ok(())
}

// Window events arrive before Windows flips the maximized flag (WM_SIZE), so
// queue them and commit only on a normal window at the end of the event batch.
pub fn commit_pending(app: &AppHandle) {
    let Some(store) = app.try_state::<WindowStateStore>() else {
        return;
    };
    {
        let store = lock_store(&store);
        if !store.tracking || (store.pending_position.is_none() && store.pending_size.is_none()) {
            return;
        }
    }
    let Some(window) = app.get_webview_window(MAIN_LABEL) else {
        let mut store = lock_store(&store);
        store.pending_position = None;
        store.pending_size = None;
        return;
    };
    let normal = !window.is_minimized().unwrap_or(true)
        && !window.is_maximized().unwrap_or(true)
        && !window.is_fullscreen().unwrap_or(false);
    let mut store = lock_store(&store);
    if !store.tracking || !normal {
        store.pending_position = None;
        store.pending_size = None;
        return;
    }
    if let Some((x, y)) = store.pending_position.take() {
        store.normal.x = x;
        store.normal.y = y;
    }
    if let Some((width, height)) = store.pending_size.take() {
        store.normal.width = width;
        store.normal.height = height;
    }
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != MAIN_LABEL {
        return;
    }
    match event {
        WindowEvent::CloseRequested { .. } => {
            let _ = save(window.app_handle());
        }
        WindowEvent::Moved(pos) => {
            if let Some(store) = window.try_state::<WindowStateStore>() {
                let mut store = lock_store(&store);
                if store.tracking {
                    store.pending_position = Some((pos.x, pos.y));
                }
            }
        }
        WindowEvent::Resized(size) if size.width > 0 && size.height > 0 => {
            if let Some(store) = window.try_state::<WindowStateStore>() {
                let mut store = lock_store(&store);
                if store.tracking {
                    store.pending_size = Some((size.width, size.height));
                }
            }
        }
        _ => {}
    }
}

fn refresh_from_window(window: &WebviewWindow, state: &mut SavedWindowState) {
    if let Ok(size) = window.inner_size() {
        if size.width > 0 && size.height > 0 {
            state.width = size.width;
            state.height = size.height;
        }
    }
    if let Ok(pos) = window.outer_position() {
        state.x = pos.x;
        state.y = pos.y;
    }
}

pub fn save(app: &AppHandle) -> Result<(), String> {
    let path = state_path(app)?;
    let store = app
        .try_state::<WindowStateStore>()
        .ok_or_else(|| "window state store is not initialized".to_string())?;
    let mut store = lock_store(&store);

    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        let maximized = window.is_maximized().unwrap_or(false);
        let fullscreen = window.is_fullscreen().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);

        // While minimized the window reports icon bounds, so keep the cache.
        let normal_now = !maximized && !fullscreen && !minimized;
        let zero_cached = store.normal.width == 0 || store.normal.height == 0;
        if !minimized && (normal_now || zero_cached) {
            refresh_from_window(&window, &mut store.normal);
        }
        store.normal.maximized = maximized;
        store.normal.fullscreen = fullscreen;
        store.normal.clear_legacy();
    }

    write_state(&path, &store.normal)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(width: u32, height: u32, x: i32, y: i32) -> SavedWindowState {
        SavedWindowState {
            width,
            height,
            x,
            y,
            ..Default::default()
        }
    }

    #[test]
    fn legacy_maximized_state_migrates_prev_position() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        fs::write(
            &path,
            r#"{"main":{"width":1200,"height":800,"x":-11,"y":25,"prev_x":51,"prev_y":115,"maximized":true,"visible":true,"decorated":true,"fullscreen":false}}"#,
        )
        .unwrap();

        let state = read_state(&path).unwrap();
        assert_eq!((state.x, state.y), (51, 115));
        assert!(state.maximized);
        assert_eq!((state.width, state.height), (1200, 800));
    }

    #[test]
    fn non_maximized_state_keeps_position_and_drops_prev() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        fs::write(
            &path,
            r#"{"main":{"width":1200,"height":800,"x":51,"y":115,"prev_x":-11,"prev_y":25,"maximized":false,"fullscreen":false}}"#,
        )
        .unwrap();

        let state = read_state(&path).unwrap();
        assert_eq!((state.x, state.y), (51, 115));
        assert_eq!(state.prev_x, None);
        assert_eq!(state.prev_y, None);
    }

    #[test]
    fn zero_size_state_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        fs::write(&path, r#"{"main":{"width":0,"height":800,"x":51,"y":115}}"#).unwrap();
        assert!(read_state(&path).is_none());

        fs::write(
            &path,
            r#"{"main":{"width":1200,"height":0,"x":51,"y":115}}"#,
        )
        .unwrap();
        assert!(read_state(&path).is_none());

        let mut zero = saved(0, 0, 0, 0);
        assert!(!zero.normalize());
    }

    #[test]
    fn missing_and_corrupt_files_read_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_state(&dir.path().join("missing.json")).is_none());

        let corrupt = dir.path().join("corrupt.json");
        fs::write(&corrupt, "{ not json").unwrap();
        assert!(read_state(&corrupt).is_none());
    }

    #[test]
    fn bom_prefixed_file_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(br#"{"main":{"width":1200,"height":800,"x":51,"y":115}}"#);
        fs::write(&path, bytes).unwrap();

        let state = read_state(&path).unwrap();
        assert_eq!((state.width, state.height), (1200, 800));
        assert_eq!((state.x, state.y), (51, 115));
    }

    #[test]
    fn write_read_roundtrip_omits_legacy_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("state.json");
        let state = SavedWindowState {
            width: 1000,
            height: 700,
            x: 51,
            y: 115,
            maximized: true,
            fullscreen: false,
            prev_x: Some(-11),
            prev_y: Some(25),
        };

        write_state(&path, &state).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("prev_x"));
        assert!(!text.contains("prev_y"));
        assert!(!text.contains("visible"));
        assert!(!text.contains("decorated"));
        assert!(text.contains("\"main\""));

        let read = read_state(&path).unwrap();
        assert_eq!(
            read,
            SavedWindowState {
                prev_x: None,
                prev_y: None,
                ..state
            }
        );
    }

    #[test]
    fn position_center_must_land_on_a_monitor() {
        let monitors = vec![(0, 0, 2560, 1600)];
        assert!(position_on_monitors(100, 100, 800, 600, &monitors));
        assert!(!position_on_monitors(3000, 100, 800, 600, &monitors));
        // Straddling the right edge: the center is off-screen.
        assert!(!position_on_monitors(2300, 100, 800, 600, &monitors));
    }

    #[test]
    fn multi_monitor_checks_negative_coordinates() {
        let monitors = vec![(0, 0, 1920, 1080), (-1920, 0, 1920, 1080)];
        assert!(position_on_monitors(-1000, 200, 800, 600, &monitors));
        assert!(!position_on_monitors(-3000, 200, 800, 600, &monitors));
    }

    #[test]
    fn disconnected_monitor_position_is_off_screen() {
        let monitors = vec![(0, 0, 1920, 1080)];
        assert!(!position_on_monitors(2500, 200, 800, 600, &monitors));
    }

    #[test]
    fn empty_monitor_list_is_off_screen() {
        assert!(!position_on_monitors(100, 100, 800, 600, &[]));
    }
}
