// The GPU preference is read before Tauri starts and becomes a WebView2
// browser argument on Windows. The decision is pure so tests never touch the
// process environment.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
const ENV_VAR: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
const CONFIG_DIR: &str = "com.tbyr.usdbee";
const PREFS_FILE: &str = "gpu.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GpuMode {
    Auto,
    #[default]
    High,
    Low,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct GpuPrefs {
    #[serde(default)]
    pub mode: GpuMode,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct GpuReport {
    pub supported: bool,
    pub switchable: bool,
    pub high_name: Option<String>,
    pub low_name: Option<String>,
    pub running_mode: GpuMode,
    pub stored_mode: GpuMode,
}

// The report of the process that is already running. The webview reads the
// browser arguments at spawn time, so a later change cannot reach it.
static REPORT: OnceLock<GpuReport> = OnceLock::new();

impl GpuMode {
    pub fn label(self) -> &'static str {
        match self {
            GpuMode::Auto => "auto",
            GpuMode::High => "high",
            GpuMode::Low => "low",
        }
    }
}

pub fn switch_for(mode: GpuMode) -> Option<&'static str> {
    match mode {
        GpuMode::Auto => None,
        GpuMode::High => Some("--force_high_performance_gpu"),
        GpuMode::Low => Some("--force_low_power_gpu"),
    }
}

// Appends the mode's switch to any existing browser arguments, dropping both
// GPU switches first so a stale switch (including one inherited from the
// parent process across relaunch) cannot win. None means the variable should
// not be set (or should be removed when it existed).
pub fn browser_arg_value(existing: Option<&str>, mode: GpuMode) -> Option<String> {
    let trimmed = existing.map(str::trim).filter(|value| !value.is_empty());
    let high_switch = switch_for(GpuMode::High).unwrap();
    let low_switch = switch_for(GpuMode::Low).unwrap();
    let kept = trimmed
        .map(|text| {
            text.split_whitespace()
                .filter(|token| *token != high_switch && *token != low_switch)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();
    match (switch_for(mode), kept.is_empty()) {
        (_, true) => switch_for(mode).map(str::to_string),
        (Some(switch), false) => Some(format!("{kept} {switch}")),
        (None, false) => Some(kept),
    }
}

pub fn prefs_path_from(base: Option<PathBuf>) -> Option<PathBuf> {
    base.map(|dir| dir.join(CONFIG_DIR).join(PREFS_FILE))
}

fn prefs_path() -> Option<PathBuf> {
    prefs_path_from(dirs::config_dir())
}

pub fn read_prefs(path: &Path) -> GpuMode {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<GpuPrefs>(&raw).ok())
        .map(|prefs| prefs.mode)
        .unwrap_or(GpuMode::High)
}

pub fn write_prefs(path: &Path, prefs: &GpuPrefs) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create {}: {e}", parent.display()))?;
    }
    let json = serde_json::to_string_pretty(prefs)
        .map_err(|e| format!("Failed to encode the GPU preference: {e}"))?;
    std::fs::write(path, json).map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

pub fn report_from(
    supported: bool,
    high_name: Option<String>,
    low_name: Option<String>,
    running_mode: GpuMode,
    stored_mode: GpuMode,
) -> GpuReport {
    let switchable =
        supported && high_name.is_some() && low_name.is_some() && high_name != low_name;
    GpuReport {
        supported,
        switchable,
        high_name,
        low_name,
        running_mode,
        stored_mode,
    }
}

// Prefs can be polluted by per-app Windows graphics preferences, so the labels
// are derived from the enumerated hardware adapters first.
#[cfg(any(target_os = "windows", test))]
fn choose_adapter_names(
    adapters: &[String],
    high_pref: Option<String>,
    low_pref: Option<String>,
    default_pref: Option<String>,
) -> (Option<String>, Option<String>) {
    let in_list = |name: Option<String>| name.filter(|n| adapters.contains(n));
    let Some(first) = adapters.first() else {
        return (None, None);
    };
    let high = in_list(high_pref).unwrap_or_else(|| first.clone());
    let low = in_list(low_pref)
        .filter(|n| *n != high)
        .or_else(|| in_list(default_pref).filter(|n| *n != high))
        .or_else(|| adapters.iter().find(|a| **a != high).cloned());
    (Some(high), low)
}

#[cfg(target_os = "windows")]
fn adapter_names() -> (Option<String>, Option<String>) {
    use windows::core::Interface;
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory2, IDXGIAdapter1, IDXGIFactory1, IDXGIFactory6,
        DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_CREATE_FACTORY_FLAGS, DXGI_GPU_PREFERENCE,
        DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, DXGI_GPU_PREFERENCE_MINIMUM_POWER,
        DXGI_GPU_PREFERENCE_UNSPECIFIED,
    };

    fn hardware_name(adapter: &IDXGIAdapter1) -> Option<String> {
        let desc = unsafe { adapter.GetDesc1().ok()? };
        if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
            return None;
        }
        let end = desc
            .Description
            .iter()
            .position(|&code| code == 0)
            .unwrap_or(desc.Description.len());
        let name = String::from_utf16_lossy(&desc.Description[..end])
            .trim()
            .to_string();
        (!name.is_empty()).then_some(name)
    }

    fn adapter_name(factory: &IDXGIFactory6, preference: DXGI_GPU_PREFERENCE) -> Option<String> {
        let adapter: IDXGIAdapter1 =
            unsafe { factory.EnumAdapterByGpuPreference(0, preference).ok()? };
        hardware_name(&adapter)
    }

    unsafe {
        let Ok(factory) = CreateDXGIFactory2::<IDXGIFactory6>(DXGI_CREATE_FACTORY_FLAGS(0)) else {
            return (None, None);
        };
        let Ok(factory1) = factory.cast::<IDXGIFactory1>() else {
            return (None, None);
        };
        let mut adapters = Vec::new();
        let mut index = 0;
        while let Ok(adapter) = factory1.EnumAdapters1(index) {
            index += 1;
            if let Some(name) = hardware_name(&adapter) {
                if !adapters.contains(&name) {
                    adapters.push(name);
                }
            }
        }
        choose_adapter_names(
            &adapters,
            adapter_name(&factory, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE),
            adapter_name(&factory, DXGI_GPU_PREFERENCE_MINIMUM_POWER),
            adapter_name(&factory, DXGI_GPU_PREFERENCE_UNSPECIFIED),
        )
    }
}

#[cfg(not(target_os = "windows"))]
fn adapter_names() -> (Option<String>, Option<String>) {
    (None, None)
}

pub fn init() -> GpuReport {
    let stored_mode = prefs_path()
        .map(|path| read_prefs(&path))
        .unwrap_or(GpuMode::High);
    let supported = cfg!(target_os = "windows");
    let (high_name, low_name) = adapter_names();
    #[cfg(target_os = "windows")]
    {
        let existing = std::env::var(ENV_VAR).ok();
        match browser_arg_value(existing.as_deref(), stored_mode) {
            Some(value) => std::env::set_var(ENV_VAR, value),
            None if existing.is_some() => std::env::remove_var(ENV_VAR),
            None => {}
        }
    }
    let report = report_from(supported, high_name, low_name, stored_mode, stored_mode);
    let _ = REPORT.set(report.clone());
    report
}

#[tauri::command]
pub fn gpu_status() -> GpuReport {
    let mut report = REPORT.get().cloned().unwrap_or_else(|| {
        report_from(
            cfg!(target_os = "windows"),
            None,
            None,
            GpuMode::High,
            GpuMode::High,
        )
    });
    if let Some(path) = prefs_path() {
        report.stored_mode = read_prefs(&path);
    }
    report
}

// Only writes the file: the running webview already read its arguments.
#[tauri::command]
pub fn set_gpu_pref(mode: GpuMode) -> Result<(), String> {
    let path = prefs_path().ok_or_else(|| "cannot resolve the config directory".to_string())?;
    write_prefs(&path, &GpuPrefs { mode })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_corrupt_and_unknown_modes_fall_back_to_high() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(PREFS_FILE);
        assert_eq!(read_prefs(&path), GpuMode::High);
        std::fs::write(&path, "{}").unwrap();
        assert_eq!(read_prefs(&path), GpuMode::High);
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(read_prefs(&path), GpuMode::High);
        std::fs::write(&path, r#"{"mode":"turbo"}"#).unwrap();
        assert_eq!(read_prefs(&path), GpuMode::High);
    }

    #[test]
    fn round_trips_low() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(CONFIG_DIR).join(PREFS_FILE);
        write_prefs(&path, &GpuPrefs { mode: GpuMode::Low }).unwrap();
        assert_eq!(read_prefs(&path), GpuMode::Low);
    }

    #[test]
    fn switch_per_mode() {
        assert_eq!(switch_for(GpuMode::Auto), None);
        assert_eq!(
            switch_for(GpuMode::High),
            Some("--force_high_performance_gpu")
        );
        assert_eq!(switch_for(GpuMode::Low), Some("--force_low_power_gpu"));
    }

    #[test]
    fn browser_args_composition() {
        assert_eq!(
            browser_arg_value(None, GpuMode::High),
            Some("--force_high_performance_gpu".to_string())
        );
        assert_eq!(
            browser_arg_value(Some(""), GpuMode::High),
            Some("--force_high_performance_gpu".to_string())
        );
        assert_eq!(
            browser_arg_value(Some("--ignore-gpu-blocklist"), GpuMode::Low),
            Some("--ignore-gpu-blocklist --force_low_power_gpu".to_string())
        );
        assert_eq!(
            browser_arg_value(Some("--ignore-gpu-blocklist"), GpuMode::Auto),
            Some("--ignore-gpu-blocklist".to_string())
        );
        assert_eq!(browser_arg_value(None, GpuMode::Auto), None);
        assert_eq!(
            browser_arg_value(
                Some("--ignore-gpu-blocklist --force_low_power_gpu"),
                GpuMode::Low
            ),
            Some("--ignore-gpu-blocklist --force_low_power_gpu".to_string())
        );
        assert_eq!(
            browser_arg_value(
                Some("--ignore-gpu-blocklist --force_high_performance_gpu --disable-gpu-sandbox"),
                GpuMode::Low
            ),
            Some("--ignore-gpu-blocklist --disable-gpu-sandbox --force_low_power_gpu".to_string())
        );
        assert_eq!(
            browser_arg_value(
                Some("--ignore-gpu-blocklist --force_low_power_gpu"),
                GpuMode::High
            ),
            Some("--ignore-gpu-blocklist --force_high_performance_gpu".to_string())
        );
        assert_eq!(
            browser_arg_value(
                Some("--ignore-gpu-blocklist --force_high_performance_gpu"),
                GpuMode::Auto
            ),
            Some("--ignore-gpu-blocklist".to_string())
        );
        assert_eq!(
            browser_arg_value(Some("--force_high_performance_gpu"), GpuMode::Auto),
            None
        );
    }

    #[test]
    fn report_switchable_cases() {
        let high = Some("NVIDIA RTX".to_string());
        let low = Some("Intel Iris Xe".to_string());
        assert!(
            report_from(
                true,
                high.clone(),
                low.clone(),
                GpuMode::High,
                GpuMode::High
            )
            .switchable
        );
        assert!(!report_from(true, high.clone(), high, GpuMode::High, GpuMode::High).switchable);
        assert!(!report_from(true, low.clone(), None, GpuMode::High, GpuMode::High).switchable);
        assert!(
            !report_from(
                false,
                Some("NVIDIA RTX".to_string()),
                low,
                GpuMode::High,
                GpuMode::High
            )
            .switchable
        );
    }

    #[test]
    fn choose_adapter_names_prefers_hardware_adapters() {
        let two = ["Intel".to_string(), "NVIDIA".to_string()];
        let polluted = choose_adapter_names(
            &two,
            Some("NVIDIA".to_string()),
            Some("NVIDIA".to_string()),
            Some("Intel".to_string()),
        );
        assert_eq!(polluted.0.as_deref(), Some("NVIDIA"));
        assert_eq!(polluted.1.as_deref(), Some("Intel"));
        let no_default = choose_adapter_names(
            &two,
            Some("NVIDIA".to_string()),
            Some("NVIDIA".to_string()),
            None,
        );
        assert_eq!(no_default.0.as_deref(), Some("NVIDIA"));
        assert_eq!(no_default.1.as_deref(), Some("Intel"));
        let low_differs = choose_adapter_names(
            &two,
            Some("NVIDIA".to_string()),
            Some("Intel".to_string()),
            None,
        );
        assert_eq!(low_differs.0.as_deref(), Some("NVIDIA"));
        assert_eq!(low_differs.1.as_deref(), Some("Intel"));

        let single = ["Intel".to_string()];
        let one = choose_adapter_names(
            &single,
            Some("Intel".to_string()),
            Some("Intel".to_string()),
            Some("Intel".to_string()),
        );
        assert_eq!(one.0.as_deref(), Some("Intel"));
        assert_eq!(one.1, None);

        assert_eq!(
            choose_adapter_names(
                &[],
                Some("NVIDIA".to_string()),
                Some("Intel".to_string()),
                None
            ),
            (None, None)
        );

        let ab = ["A".to_string(), "B".to_string()];
        let no_high = choose_adapter_names(&ab, None, None, None);
        assert_eq!(no_high.0.as_deref(), Some("A"));
        assert_eq!(no_high.1.as_deref(), Some("B"));

        let software = choose_adapter_names(
            &two,
            Some("Microsoft Basic Render Driver".to_string()),
            Some("Microsoft Basic Render Driver".to_string()),
            Some("Microsoft Basic Render Driver".to_string()),
        );
        assert_eq!(software.0.as_deref(), Some("Intel"));
        assert_eq!(software.1.as_deref(), Some("NVIDIA"));
    }

    #[test]
    fn prefs_path_joins_config_dir() {
        let path = prefs_path_from(Some(PathBuf::from("base"))).unwrap();
        assert!(path.ends_with(Path::new(CONFIG_DIR).join(PREFS_FILE)));
        assert_eq!(prefs_path_from(None), None);
    }
}
