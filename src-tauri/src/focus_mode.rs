use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager, State};
use winapi::shared::minwindef::{BOOL, FALSE, LPARAM, TRUE};
use winapi::shared::windef::HWND;
use winapi::um::errhandlingapi::GetLastError;
use winapi::um::handleapi::CloseHandle;
use winapi::um::processthreadsapi::{
    GetCurrentProcessId, OpenProcess, TerminateProcess,
};
use winapi::um::psapi::GetModuleFileNameExW;
use winapi::um::winnt::PROCESS_QUERY_LIMITED_INFORMATION;
use winapi::um::winuser::{
    EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
};

const FOCUS_COOLDOWN_SECS: u64 = 5 * 60;
const WATCHER_INTERVAL: Duration = Duration::from_secs(1);
const PROCESS_TERMINATE: u32 = 0x0001;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BlockedApp {
    pub id: String,
    pub label: String,
    pub executable_name: String,
    pub short_name: String,
    pub executable_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RunningApp {
    pub process_id: u32,
    pub label: String,
    pub executable_name: String,
    pub short_name: String,
    pub executable_path: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct FocusStatus {
    pub active: bool,
    pub blocking: bool,
    pub blocked_apps: Vec<BlockedApp>,
    pub cooldown_remaining_secs: Option<u64>,
    pub cooldown_ends_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct FocusModeStateInner {
    pub active: bool,
    pub blocked_apps: Vec<BlockedApp>,
    pub cooldown_ends_at: Option<u64>,
}

impl FocusModeStateInner {
    fn is_blocking(&self) -> bool {
        self.active || cooldown_active(self.cooldown_ends_at)
    }
}

#[derive(Clone)]
pub(crate) struct FocusModeState(pub(crate) Arc<Mutex<FocusModeStateInner>>);

impl Default for FocusModeState {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(FocusModeStateInner {
            active: false,
            blocked_apps: Vec::new(),
            cooldown_ends_at: None,
        })))
    }
}

impl FocusModeState {
    pub(crate) fn clone_inner(&self) -> Arc<Mutex<FocusModeStateInner>> {
        self.0.clone()
    }
}

pub(crate) fn load_focus_state(app: &AppHandle, state: &FocusModeState) {
    let Ok(path) = focus_state_path(app) else {
        return;
    };

    let Ok(contents) = fs::read_to_string(path) else {
        return;
    };

    let Ok(inner) = serde_json::from_str::<FocusModeStateInner>(&contents) else {
        return;
    };

    let mut guard = state.0.lock().unwrap();
    *guard = inner;
}

pub(crate) fn spawn_watcher(state: FocusModeState, app: AppHandle) {
    thread::spawn(move || watcher_loop(state, app));
}

pub(crate) fn start_focus_mode(
    app: &AppHandle,
    inner: &mut FocusModeStateInner,
) -> Result<FocusStatus, String> {
    inner.active = true;
    inner.cooldown_ends_at = None;
    save_focus_state(app, inner)?;
    emit_focus_status(app, inner);
    Ok(status_from_inner(inner))
}

pub(crate) fn request_stop_focus_mode(
    app: &AppHandle,
    inner: &mut FocusModeStateInner,
) -> Result<FocusStatus, String> {
    if !inner.active && inner.cooldown_ends_at.is_none() {
        return Ok(status_from_inner(inner));
    }

    inner.active = false;
    inner.cooldown_ends_at = Some(unix_now() + FOCUS_COOLDOWN_SECS);
    save_focus_state(app, inner)?;
    emit_focus_status(app, inner);
    Ok(status_from_inner(inner))
}

pub(crate) fn unblock_apps(
    app: &AppHandle,
    inner: &mut FocusModeStateInner,
) -> Result<FocusStatus, String> {
    if cooldown_active(inner.cooldown_ends_at) {
        return Err("Cooldown is still active.".to_string());
    }

    inner.active = false;
    inner.cooldown_ends_at = None;
    save_focus_state(app, inner)?;
    emit_focus_status(app, inner);
    Ok(status_from_inner(inner))
}

fn watcher_loop(state: FocusModeState, app: AppHandle) {
    loop {
        let mut changed = false;

        {
            let mut inner = state.0.lock().unwrap();
            if let Some(end) = inner.cooldown_ends_at {
                if unix_now() >= end {
                    inner.cooldown_ends_at = None;
                    changed = true;
                }
            }
        }

        if changed {
            if let Ok(inner) = state.0.lock() {
                let _ = save_focus_state(&app, &inner);
                emit_focus_status(&app, &inner);
            }
        }

        let should_block = state
            .0
            .lock()
            .map(|inner| inner.is_blocking())
            .unwrap_or(false);

        if should_block {
            let blocked_apps = state
                .0
                .lock()
                .map(|inner| inner.blocked_apps.clone())
                .unwrap_or_default();

            let terminated = enforce_blocked_apps(&blocked_apps);
            if !terminated.is_empty() {
                eprintln!(
                    "Focus Mode blocked {} app(s): {}",
                    terminated.len(),
                    terminated.join(", ")
                );
            }
        }

        thread::sleep(WATCHER_INTERVAL);
    }
}

fn focus_state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(dir.join("focus-mode.json"))
}

fn save_focus_state(app: &AppHandle, inner: &FocusModeStateInner) -> Result<(), String> {
    let path = focus_state_path(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let contents = serde_json::to_string_pretty(inner).map_err(|error| error.to_string())?;
    fs::write(path, contents).map_err(|error| error.to_string())
}

fn emit_focus_status(app: &AppHandle, inner: &FocusModeStateInner) {
    let _ = app.emit("focus-mode-updated", status_from_inner(inner));
}

fn status_from_inner(inner: &FocusModeStateInner) -> FocusStatus {
    FocusStatus {
        active: inner.active,
        blocking: inner.is_blocking(),
        blocked_apps: inner.blocked_apps.clone(),
        cooldown_remaining_secs: inner
            .cooldown_ends_at
            .map(|end| end.saturating_sub(unix_now())),
        cooldown_ends_at: inner.cooldown_ends_at,
    }
}

fn cooldown_active(cooldown_ends_at: Option<u64>) -> bool {
    cooldown_ends_at
        .map(|end| unix_now() < end)
        .unwrap_or(false)
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[tauri::command]
pub async fn focus_get_status(state: State<'_, FocusModeState>) -> Result<FocusStatus, String> {
    let inner = state.0.lock().unwrap();
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub async fn focus_set_apps(
    app: AppHandle,
    state: State<'_, FocusModeState>,
    apps: Vec<BlockedApp>,
) -> Result<FocusStatus, String> {
    let mut inner = state.0.lock().unwrap();
    inner.blocked_apps = dedupe_blocked_apps(apps.into_iter().map(normalize_blocked_app));
    save_focus_state(&app, &inner)?;
    emit_focus_status(&app, &inner);
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub async fn focus_add_app(
    app: AppHandle,
    state: State<'_, FocusModeState>,
    app_to_add: BlockedApp,
) -> Result<FocusStatus, String> {
    let mut inner = state.0.lock().unwrap();
    let normalized = normalize_blocked_app(app_to_add);

    if let Some(existing) = inner
        .blocked_apps
        .iter_mut()
        .find(|existing| same_blocked_app(existing, &normalized))
    {
        existing.label = if existing.label.trim().is_empty() {
            normalized.label
        } else {
            existing.label.clone()
        };
        existing.executable_name = normalized.executable_name;
        existing.short_name = normalized.short_name;
        existing.executable_path = normalized
            .executable_path
            .clone()
            .or_else(|| existing.executable_path.clone());
    } else {
        inner.blocked_apps.push(normalized);
    }

    save_focus_state(&app, &inner)?;
    emit_focus_status(&app, &inner);
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub async fn focus_remove_app(
    app: AppHandle,
    state: State<'_, FocusModeState>,
    id: String,
) -> Result<FocusStatus, String> {
    let mut inner = state.0.lock().unwrap();
    inner.blocked_apps.retain(|candidate| candidate.id != id);
    save_focus_state(&app, &inner)?;
    emit_focus_status(&app, &inner);
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub async fn focus_start(
    app: AppHandle,
    state: State<'_, FocusModeState>,
) -> Result<FocusStatus, String> {
    let mut inner = state.0.lock().unwrap();
    start_focus_mode(&app, &mut inner)
}

#[tauri::command]
pub async fn focus_stop_request(
    app: AppHandle,
    state: State<'_, FocusModeState>,
) -> Result<FocusStatus, String> {
    let mut inner = state.0.lock().unwrap();
    request_stop_focus_mode(&app, &mut inner)
}

#[tauri::command]
pub async fn focus_unblock_apps(
    app: AppHandle,
    state: State<'_, FocusModeState>,
) -> Result<FocusStatus, String> {
    let mut inner = state.0.lock().unwrap();
    unblock_apps(&app, &mut inner)
}

#[tauri::command]
pub async fn focus_list_running_apps() -> Result<Vec<RunningApp>, String> {
    Ok(list_running_apps())
}

pub(crate) fn normalize_blocked_app(app: BlockedApp) -> BlockedApp {
    let raw = app.executable_name.trim();
    let raw_path = app
        .executable_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());

    let path = raw_path
        .filter(|path| path.contains('\\') || path.contains('/') || path.to_lowercase().ends_with(".exe"))
        .map(PathBuf::from);

    let file_name = path
        .as_ref()
        .and_then(|path| path.file_name())
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| raw.to_string());

    let short_name = Path::new(&file_name)
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_else(|| file_name.clone());

    let label = if app.label.trim().is_empty() {
        short_name.clone()
    } else {
        app.label.trim().to_string()
    };

    BlockedApp {
        id: if app.id.trim().is_empty() {
            make_id()
        } else {
            app.id
        },
        label,
        executable_name: file_name.to_lowercase(),
        short_name: short_name.to_lowercase(),
        executable_path: path.map(normalize_path_string),
    }
}

fn dedupe_blocked_apps(apps: impl Iterator<Item = BlockedApp>) -> Vec<BlockedApp> {
    let mut result = Vec::new();

    for app in apps {
        let normalized = normalize_blocked_app(app);
        if result
            .iter()
            .any(|existing: &BlockedApp| same_blocked_app(existing, &normalized))
        {
            continue;
        }
        result.push(normalized);
    }

    result
}

fn same_blocked_app(left: &BlockedApp, right: &BlockedApp) -> bool {
    if let (Some(left_path), Some(right_path)) = (&left.executable_path, &right.executable_path) {
        if left_path == right_path {
            return true;
        }
    }

    left.executable_name == right.executable_name
        || left.short_name == right.short_name
        || left.executable_name == right.short_name
        || left.short_name == right.executable_name
}

fn enforce_blocked_apps(blocked_apps: &[BlockedApp]) -> Vec<String> {
    let mut terminated = Vec::new();
    let mut seen = HashSet::new();

    for running in list_running_apps() {
        let path = Path::new(&running.executable_path);
        if blocked_apps
            .iter()
            .any(|blocked| blocked_app_matches_path(path, blocked))
            && seen.insert(running.process_id)
        {
            if terminate_process(running.process_id).is_ok() {
                terminated.push(running.label);
            }
        }
    }

    terminated
}

fn blocked_app_matches_path(path: &Path, blocked: &BlockedApp) -> bool {
    let normalized_path = normalize_path_string(path);
    let file_name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string().to_lowercase())
        .unwrap_or_default();
    let short_name = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_string().to_lowercase())
        .unwrap_or_default();

    if blocked
        .executable_path
        .as_ref()
        .is_some_and(|blocked_path| blocked_path == &normalized_path)
    {
        return true;
    }

    file_name == blocked.executable_name
        || short_name == blocked.short_name
        || file_name == blocked.short_name
        || short_name == blocked.executable_name
}

fn normalize_path_string(path: impl AsRef<Path>) -> String {
    path.as_ref()
        .components()
        .map(|component| component.as_os_str().to_string_lossy().to_lowercase())
        .collect::<Vec<_>>()
        .join(std::path::MAIN_SEPARATOR_STR)
}

fn list_running_apps() -> Vec<RunningApp> {
    let current_pid = unsafe { GetCurrentProcessId() };
    let mut seen = HashSet::new();
    let mut apps = Vec::new();

    for hwnd in visible_windows() {
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }

        if pid == 0 || pid == current_pid || !seen.insert(pid) {
            continue;
        }

        let Some(executable_path) = process_path(pid) else {
            continue;
        };

        let path = Path::new(&executable_path);
        let executable_name = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| executable_path.clone());
        let short_name = path
            .file_stem()
            .map(|stem| stem.to_string_lossy().to_string())
            .unwrap_or_else(|| executable_name.clone());
        let label = window_title(hwnd).unwrap_or_else(|| short_name.clone());

        apps.push(RunningApp {
            process_id: pid,
            label,
            executable_name,
            short_name,
            executable_path,
        });
    }

    apps.sort_by(|left, right| left.label.to_lowercase().cmp(&right.label.to_lowercase()));
    apps
}

fn visible_windows() -> Vec<HWND> {
    let mut windows = Vec::new();

    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_proc),
            &mut windows as *mut Vec<HWND> as LPARAM,
        );
    }

    windows
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if IsWindowVisible(hwnd) != 0 {
        let windows = &mut *(lparam as *mut Vec<HWND>);
        windows.push(hwnd);
    }

    TRUE
}

fn window_title(hwnd: HWND) -> Option<String> {
    unsafe {
        let length = GetWindowTextLengthW(hwnd);
        if length <= 0 {
            return None;
        }

        let mut buffer = vec![0u16; length as usize + 1];
        let copied = GetWindowTextW(hwnd, buffer.as_mut_ptr(), buffer.len() as i32);
        if copied <= 0 {
            return None;
        }

        let title = OsString::from_wide(&buffer[..copied as usize])
            .to_string_lossy()
            .to_string();
        let title = title.trim();
        if title.is_empty() {
            None
        } else {
            Some(title.to_string())
        }
    }
}

fn process_path(pid: u32) -> Option<String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if handle.is_null() {
            return None;
        }

        let _guard = HandleGuard(handle);
        let mut buffer = vec![0u16; 32767];

        let size = GetModuleFileNameExW(handle, std::ptr::null_mut(), buffer.as_mut_ptr(), buffer.len() as u32);
        if size == 0 {
            return None;
        }

        Some(
            OsString::from_wide(&buffer[..size as usize])
                .to_string_lossy()
                .to_string(),
        )
    }
}

fn terminate_process(pid: u32) -> Result<(), String> {
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
        if handle.is_null() {
            let code = GetLastError();
            return Err(format!("Failed to open process {pid}: {code}"));
        }

        let _guard = HandleGuard(handle);
        let ok = TerminateProcess(handle, 1);
        if ok == 0 {
            let code = GetLastError();
            return Err(format!("Failed to terminate process {pid}: {code}"));
        }
    }

    Ok(())
}

struct HandleGuard(*mut winapi::ctypes::c_void);

impl Drop for HandleGuard {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn make_id() -> String {
    let now = unix_now();
    format!("{now}-{}", rand_id_suffix())
}

fn rand_id_suffix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u64
}
