mod metadata;

use base64::Engine;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Position, State, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;

#[derive(Clone)]
struct RuntimeSettings {
    auto_capture: bool,
    auto_open_modal: bool,
    unfocused_capture_mode: String,
    popup_position: String,
    minimize_to_tray: bool,
    global_hotkey: String,
}

impl Default for RuntimeSettings {
    fn default() -> Self {
        Self {
            auto_capture: true,
            auto_open_modal: false,
            unfocused_capture_mode: "notify".to_string(),
            popup_position: "bottom-right".to_string(),
            minimize_to_tray: true,
            global_hotkey: "Ctrl+Shift+P".to_string(),
        }
    }
}

struct AppState {
    pending_popup: Mutex<Option<serde_json::Value>>,
    settings: Mutex<RuntimeSettings>,
    last_clipboard_text: Mutex<String>,
    dismissed_url: Mutex<String>,
    db_lock: Mutex<()>,
    /// Epoch ms of the reminder wake-up currently registered with the OS
    /// scheduler (0 = none registered, -1 = unknown / never synced).
    scheduled_wakeup: Mutex<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StorageInfo {
    data_dir: String,
    thumbs_dir: String,
    db_path: String,
    platform: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkSavedPayload {
    link_id: String,
    url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenMainPayload {
    url: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipboardCapturedPayload {
    url: String,
    category_id: String,
    category_label: String,
    sub_type: Option<String>,
    domain: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReminderFiredPayload {
    id: String,
    title: String,
    url: String,
}

fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn pinbox_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let base = app
        .path()
        .data_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("Failed to resolve data directory: {e}"))?;

    let data_dir = base.join("PinBox");
    let thumbs_dir = data_dir.join("thumbs");
    let db_path = data_dir.join("db.json");

    std::fs::create_dir_all(&data_dir).map_err(|e| format!("Failed to create data dir: {e}"))?;
    std::fs::create_dir_all(&thumbs_dir).map_err(|e| format!("Failed to create thumbs dir: {e}"))?;

    Ok((data_dir, thumbs_dir, db_path))
}

fn sanitize_filename(name: &str) -> Result<String, String> {
    let file_name = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Invalid filename".to_string())?;
    if file_name.is_empty() || file_name == "." || file_name == ".." {
        return Err("Invalid filename".to_string());
    }
    Ok(file_name.to_string())
}

fn sync_settings_from_json(state: &AppState, raw: &str) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw) else {
        return;
    };
    let Some(s) = val.get("settings") else {
        return;
    };
    let Ok(mut guard) = state.settings.lock() else {
        return;
    };

    let migrated = val
        .get("tauriBackgroundMigrated")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if let Some(v) = s.get("autoCapture").and_then(|v| v.as_bool()) {
        guard.auto_capture = v;
    }
    if let Some(v) = s.get("autoOpenModal").and_then(|v| v.as_bool()) {
        guard.auto_open_modal = v;
    }
    if let Some(v) = s.get("unfocusedCaptureMode").and_then(|v| v.as_str()) {
        guard.unfocused_capture_mode = v.to_string();
    }
    if let Some(v) = s.get("popupPosition").and_then(|v| v.as_str()) {
        guard.popup_position = v.to_string();
    }
    if let Some(v) = s.get("minimizeToTray").and_then(|v| v.as_bool()) {
        guard.minimize_to_tray = if migrated { v } else { true };
    }
    if let Some(v) = s.get("globalHotkey").and_then(|v| v.as_str()) {
        guard.global_hotkey = v.to_string();
    }
}

fn apply_global_shortcut(app: &AppHandle, hotkey_str: &str) -> Result<(), String> {
    let manager = app.global_shortcut();
    let _ = manager.unregister_all();

    let trimmed = hotkey_str.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("off") || trimmed.eq_ignore_ascii_case("none") {
        return Ok(());
    }

    let shortcut: Shortcut = trimmed
        .parse()
        .map_err(|e| format!("Invalid shortcut '{trimmed}': {e}"))?;

    manager
        .register(shortcut)
        .map_err(|e| format!("Could not register shortcut '{trimmed}' (may be in use): {e}"))?;

    Ok(())
}

fn show_and_focus_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn compute_popup_physical_coords(
    app: &AppHandle,
    position: &str,
    lw: f64,
    lh: f64,
    margin: f64,
) -> (i32, i32, f64) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|pt| app.monitor_from_point(pt.x, pt.y).ok().flatten())
        .or_else(|| {
            app.get_webview_window("main")
                .and_then(|w| w.current_monitor().ok().flatten())
        })
        .or_else(|| app.primary_monitor().ok().flatten());

    if let Some(mon) = monitor {
        let work = mon.work_area();
        let scale = mon.scale_factor().max(1.0);
        let pw = (lw * scale).round() as i32;
        let ph = (lh * scale).round() as i32;
        let m = (margin * scale).round() as i32;

        let x = match position {
            "bottom-left" => work.position.x + m,
            "bottom-center" => work.position.x + ((work.size.width as i32 - pw) / 2),
            _ => work.position.x + work.size.width as i32 - pw - m,
        };
        let y = work.position.y + work.size.height as i32 - ph - m;
        (x, y, scale)
    } else {
        (40, 40, 1.0)
    }
}

fn open_quick_save_popup_internal(
    app: &AppHandle,
    capture_data: serde_json::Value,
    position: &str,
) -> Result<(), String> {
    {
        let state = app.state::<AppState>();
        let mut pending = state.pending_popup.lock().map_err(|e| e.to_string())?;
        *pending = Some(capture_data.clone());
    }

    let (phys_x, phys_y, scale) = compute_popup_physical_coords(app, position, 312.0, 136.0, 12.0);

    if let Some(existing) = app.get_webview_window("quick-save") {
        let _ = existing.set_position(Position::Physical(PhysicalPosition::new(phys_x, phys_y)));
        let _ = existing.emit("pinbox:popup-update", capture_data);
        let _ = existing.show();
        return Ok(());
    }

    let logical_x = phys_x as f64 / scale;
    let logical_y = phys_y as f64 / scale;

    WebviewWindowBuilder::new(app, "quick-save", WebviewUrl::App("popup.html".into()))
        .title("PinBox Quick Save")
        .inner_size(312.0, 136.0)
        .min_inner_size(312.0, 136.0)
        .max_inner_size(312.0, 136.0)
        .position(logical_x, logical_y)
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .shadow(true)
        .visible(true)
        .build()
        .map_err(|e| format!("Failed to create Quick-Save popup: {e}"))?;

    Ok(())
}

fn spawn_windows_balloon_notification<F>(title: String, body: String, on_click: F)
where
    F: FnOnce() + Send + 'static,
{
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let title_b64 = base64::engine::general_purpose::STANDARD.encode(title.as_bytes());
        let body_b64 = base64::engine::general_purpose::STANDARD.encode(body.as_bytes());

        let ps_script = format!(
            r#"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{title_b64}'))
$b = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('{body_b64}'))
$script:clicked = $false
$ctx = New-Object System.Windows.Forms.ApplicationContext
$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = [System.Drawing.SystemIcons]::Information
$ni.Visible = $true
$ni.add_BalloonTipClicked({{
  $script:clicked = $true
  $ctx.ExitThread()
}})
$ni.add_BalloonTipClosed({{
  $ctx.ExitThread()
}})
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 9000
$timer.add_Tick({{
  $timer.Stop()
  $ctx.ExitThread()
}})
$timer.Start()
$ni.ShowBalloonTip(8500, $t, $b, [System.Windows.Forms.ToolTipIcon]::Info)
[System.Windows.Forms.Application]::Run($ctx)
$timer.Dispose()
$ni.Visible = $false
$ni.Dispose()
if ($script:clicked) {{ exit 10 }} else {{ exit 0 }}
"#
        );

        let utf16: Vec<u8> = ps_script
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        let encoded_cmd = base64::engine::general_purpose::STANDARD.encode(utf16);

        std::thread::spawn(move || {
            let status = std::process::Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-EncodedCommand",
                    &encoded_cmd,
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .status();

            if let Ok(exit) = status {
                if exit.code() == Some(10) {
                    on_click();
                }
            }
        });
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (title, body);
        on_click();
    }
}

fn show_clickable_notification_internal(
    app: AppHandle,
    capture_data: serde_json::Value,
    title: String,
    body: String,
    pos: String,
) -> Result<(), String> {
    spawn_windows_balloon_notification(title, body, move || {
        let _ = open_quick_save_popup_internal(&app, capture_data, &pos);
    });
    Ok(())
}

async fn trigger_hotkey_capture(app: AppHandle) {
    let settings = app
        .state::<AppState>()
        .settings
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let clip_text = app.clipboard().read_text().ok().unwrap_or_default();
    if let Some(url) = metadata::extract_url_from_text(&clip_text) {
        let cat = metadata::categorize_url(&url);
        let meta = match metadata::fetch_link_metadata_impl(&url).await {
            Ok(m) => m,
            Err(_) => metadata::LinkMetadataResult {
                url: url.clone(),
                category_id: cat.category_id,
                category_label: cat.category_label,
                sub_type: cat.sub_type,
                domain: cat.domain.clone(),
                title: if cat.domain.is_empty() {
                    url.clone()
                } else {
                    cat.domain
                },
                description: String::new(),
                image_url: String::new(),
            },
        };

        let payload = serde_json::json!({
            "url": meta.url,
            "categoryId": meta.category_id,
            "subType": meta.sub_type,
            "domain": meta.domain,
            "title": meta.title,
            "description": meta.description,
            "imageUrl": meta.image_url,
            "defaultGroupId": ""
        });
        let _ = open_quick_save_popup_internal(&app, payload, &settings.popup_position);
    } else {
        show_and_focus_main(&app);
    }
}

async fn handle_background_captured_url(app: AppHandle, url: String) {
    let settings = {
        let state = app.state::<AppState>();
        state
            .settings
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    };

    if settings.auto_open_modal {
        show_and_focus_main(&app);
        let _ = app.emit_to("main", "pinbox:open-main", OpenMainPayload { url });
        return;
    }

    let (is_visible, is_minimized, is_focused) = app
        .get_webview_window("main")
        .map(|w| {
            (
                w.is_visible().unwrap_or(false),
                w.is_minimized().unwrap_or(false),
                w.is_focused().unwrap_or(false),
            )
        })
        .unwrap_or((false, false, false));

    let main_active = is_visible && !is_minimized && is_focused;
    let cat = metadata::categorize_url(&url);

    if main_active {
        let _ = app.emit_to(
            "main",
            "pinbox:clipboard-captured",
            ClipboardCapturedPayload {
                url: url.clone(),
                category_id: cat.category_id.clone(),
                category_label: cat.category_label.clone(),
                sub_type: cat.sub_type.clone(),
                domain: cat.domain.clone(),
            },
        );
    }

    let meta = match metadata::fetch_link_metadata_impl(&url).await {
        Ok(m) => m,
        Err(_) => metadata::LinkMetadataResult {
            url: url.clone(),
            category_id: cat.category_id.clone(),
            category_label: cat.category_label.clone(),
            sub_type: cat.sub_type.clone(),
            domain: cat.domain.clone(),
            title: if cat.domain.is_empty() {
                url.clone()
            } else {
                cat.domain.clone()
            },
            description: String::new(),
            image_url: String::new(),
        },
    };

    let _ = app.emit_to("main", "pinbox:clipboard-metadata", meta.clone());

    if !main_active {
        let payload = serde_json::json!({
            "url": meta.url,
            "categoryId": meta.category_id,
            "subType": meta.sub_type,
            "domain": meta.domain,
            "title": meta.title,
            "description": meta.description,
            "imageUrl": meta.image_url,
            "defaultGroupId": ""
        });

        match settings.unfocused_capture_mode.as_str() {
            "popup" => {
                let _ = open_quick_save_popup_internal(&app, payload, &settings.popup_position);
            }
            "notify" => {
                let title = format!("PinBox · {} Link Copied", meta.category_label);
                let preview = if !meta.title.is_empty() {
                    meta.title.as_str()
                } else {
                    meta.domain.as_str()
                };
                let body = format!("{preview}\nClick here to Quick Save");
                let _ = show_clickable_notification_internal(
                    app,
                    payload,
                    title,
                    body,
                    settings.popup_position,
                );
            }
            _ => {}
        }
    }
}

// ---------- Reminder wake-ups while PinBox is fully closed ----------
//
// The in-process watcher only fires reminders while PinBox is running. To also
// deliver them after the app was quit, we keep ONE Windows Task Scheduler task
// ("PinBox\\ReminderWakeup") pointed at the earliest pending reminder. When it
// fires, Windows launches PinBox silently (--minimized --reminder-wake); the
// normal watcher then shows the notification and re-arms the task for the next
// reminder. If PinBox is already running, single-instance swallows the launch.

const REMINDER_TASK_NAME: &str = "PinBox\\ReminderWakeup";
const REMINDER_WAKE_ARG: &str = "--reminder-wake";

/// Earliest pending (future, not yet fired, not trashed) reminder in a db.json value.
fn next_pending_reminder_ms(db: &serde_json::Value, now: i64) -> Option<i64> {
    db.get("links")?
        .as_array()?
        .iter()
        .filter(|l| l.get("deletedAt").and_then(|v| v.as_i64()).unwrap_or(0) <= 0)
        .filter(|l| l.get("remindedAt").and_then(|v| v.as_i64()).unwrap_or(0) == 0)
        .filter_map(|l| l.get("remindAt").and_then(|v| v.as_i64()))
        .filter(|&t| t > now)
        .min()
}

/// Epoch ms -> "YYYY-MM-DDTHH:MM:SSZ" (UTC), rounded UP to the next whole minute
/// so the reminder is already due when the task launches PinBox.
fn epoch_ms_to_utc_boundary(ms: i64) -> String {
    let secs = (ms + 59_999).div_euclid(60_000) * 60;
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    // Howard Hinnant's civil_from_days
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:00Z",
        sod / 3600,
        (sod % 3600) / 60
    )
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn build_reminder_task_xml(exe_path: &str, start_boundary_utc: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Shows your PinBox link reminders even when PinBox is closed.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>{start}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{exe}</Command>
      <Arguments>--minimized {wake}</Arguments>
    </Exec>
  </Actions>
</Task>
"#,
        start = start_boundary_utc,
        exe = xml_escape(exe_path),
        wake = REMINDER_WAKE_ARG
    )
}

#[cfg(target_os = "windows")]
fn run_schtasks(args: &[&str]) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::process::Command::new("schtasks")
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// Register / move / remove the OS wake-up task so it matches the next pending
/// reminder in `db_raw`. Cheap when nothing changed (no process is spawned).
fn sync_reminder_wakeup(app: &AppHandle, db_raw: &str) {
    let Ok(db) = serde_json::from_str::<serde_json::Value>(db_raw) else {
        return;
    };
    let target = next_pending_reminder_ms(&db, now_epoch_ms()).unwrap_or(0);

    let state = app.state::<AppState>();
    {
        let Ok(current) = state.scheduled_wakeup.lock() else {
            return;
        };
        if *current == target {
            return;
        }
    }

    #[cfg(target_os = "windows")]
    let ok = {
        if target == 0 {
            run_schtasks(&["/Delete", "/F", "/TN", REMINDER_TASK_NAME]);
            true
        } else {
            let exe = std::env::current_exe()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let Ok((data_dir, _, _)) = pinbox_dirs(app) else {
                return;
            };
            let xml_path = data_dir.join("reminder-task.xml");
            let xml = build_reminder_task_xml(&exe, &epoch_ms_to_utc_boundary(target));
            // Task Scheduler expects UTF-16LE with BOM for XML imports.
            let mut bytes: Vec<u8> = vec![0xFF, 0xFE];
            for u in xml.encode_utf16() {
                bytes.extend_from_slice(&u.to_le_bytes());
            }
            let written = std::fs::write(&xml_path, bytes).is_ok();
            let xml_str = xml_path.to_string_lossy().to_string();
            written
                && !exe.is_empty()
                && run_schtasks(&["/Create", "/F", "/TN", REMINDER_TASK_NAME, "/XML", &xml_str])
        }
    };
    #[cfg(not(target_os = "windows"))]
    let ok = true;

    if ok {
        if let Ok(mut current) = state.scheduled_wakeup.lock() {
            *current = target;
        }
    }
}

/// Run the sync off the UI / command thread (spawning schtasks takes ~100ms).
fn sync_reminder_wakeup_async(app: &AppHandle, db_raw: String) {
    let app = app.clone();
    std::thread::spawn(move || sync_reminder_wakeup(&app, &db_raw));
}

fn check_due_reminders(app: &AppHandle) {
    let Ok((_, _, db_path)) = pinbox_dirs(app) else {
        return;
    };

    let due_items: Vec<(String, String, String)> = {
        let state = app.state::<AppState>();
        let Ok(_guard) = state.db_lock.lock() else {
            return;
        };
        let Ok(raw) = std::fs::read_to_string(&db_path) else {
            return;
        };
        let Ok(mut db) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return;
        };

        let now = now_epoch_ms();
        let mut fired = Vec::new();
        let mut changed = false;

        if let Some(links) = db.get_mut("links").and_then(|v| v.as_array_mut()) {
            for link in links.iter_mut() {
                let is_deleted = link
                    .get("deletedAt")
                    .and_then(|v| v.as_i64())
                    .map(|t| t > 0)
                    .unwrap_or(false);
                if is_deleted {
                    continue;
                }
                let remind_at = link.get("remindAt").and_then(|v| v.as_i64()).unwrap_or(0);
                let reminded_at = link.get("remindedAt").and_then(|v| v.as_i64()).unwrap_or(0);
                if remind_at > 0 && remind_at <= now && reminded_at == 0 {
                    let id = link
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let title = link
                        .get("title")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Saved Link")
                        .to_string();
                    let url = link
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    if !url.is_empty() {
                        if let Some(obj) = link.as_object_mut() {
                            obj.insert("remindedAt".to_string(), serde_json::json!(now));
                            changed = true;
                            fired.push((id, title, url));
                        }
                    }
                }
            }
        }

        if changed {
            if let Ok(updated) = serde_json::to_string_pretty(&db) {
                let _ = std::fs::write(&db_path, &updated);
                sync_reminder_wakeup_async(app, updated);
            }
        }
        fired
    };

    for (id, title, url) in due_items {
        let _ = app.emit_to(
            "main",
            "pinbox:reminder-fired",
            ReminderFiredPayload {
                id,
                title: title.clone(),
                url: url.clone(),
            },
        );
        let app_for_click = app.clone();
        let url_for_click = url.clone();
        let notif_title = "PinBox Reminder · Read Later".to_string();
        let notif_body = format!("{title}\nClick here to open saved link");
        spawn_windows_balloon_notification(notif_title, notif_body, move || {
            let _ = app_for_click
                .opener()
                .open_url(url_for_click.as_str(), None::<&str>);
        });
    }
}

async fn background_clipboard_loop(app: AppHandle) {
    let mut tick: u64 = 14; // check due reminders quickly ~1s after startup
    loop {
        tokio::time::sleep(Duration::from_millis(800)).await;
        tick = tick.wrapping_add(1);

        if tick % 15 == 0 {
            check_due_reminders(&app);
        }

        let auto_capture = app
            .state::<AppState>()
            .settings
            .lock()
            .map(|g| g.auto_capture)
            .unwrap_or(true);
        if !auto_capture {
            continue;
        }

        let Ok(text) = app.clipboard().read_text() else {
            continue;
        };
        if text.is_empty() {
            continue;
        }

        let is_new = {
            let state = app.state::<AppState>();
            let Ok(mut last) = state.last_clipboard_text.lock() else {
                continue;
            };
            if *last == text {
                false
            } else {
                *last = text.clone();
                true
            }
        };

        if !is_new {
            continue;
        }

        let Some(url) = metadata::extract_url_from_text(&text) else {
            continue;
        };

        let is_dismissed = app
            .state::<AppState>()
            .dismissed_url
            .lock()
            .map(|g| *g == url)
            .unwrap_or(false);

        if is_dismissed {
            continue;
        }

        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            handle_background_captured_url(app_clone, url).await;
        });
    }
}

#[tauri::command]
fn get_storage_info(app: AppHandle) -> Result<StorageInfo, String> {
    let (data_dir, thumbs_dir, db_path) = pinbox_dirs(&app)?;
    Ok(StorageInfo {
        data_dir: data_dir.to_string_lossy().to_string(),
        thumbs_dir: thumbs_dir.to_string_lossy().to_string(),
        db_path: db_path.to_string_lossy().to_string(),
        platform: std::env::consts::OS.to_string(),
    })
}

#[tauri::command]
fn load_db_text(app: AppHandle, state: State<AppState>) -> Result<Option<String>, String> {
    let (_, _, db_path) = pinbox_dirs(&app)?;
    let _guard = state.db_lock.lock().map_err(|e| e.to_string())?;
    match std::fs::read_to_string(&db_path) {
        Ok(raw) => {
            sync_settings_from_json(&state, &raw);
            Ok(Some(raw))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Failed to read db.json: {e}")),
    }
}

#[tauri::command]
fn save_db_text(app: AppHandle, state: State<AppState>, content: String) -> Result<(), String> {
    let (_, _, db_path) = pinbox_dirs(&app)?;
    let _guard = state.db_lock.lock().map_err(|e| e.to_string())?;
    sync_settings_from_json(&state, &content);
    std::fs::write(&db_path, &content).map_err(|e| format!("Failed to write db.json: {e}"))?;
    sync_reminder_wakeup_async(&app, content);
    Ok(())
}

#[tauri::command]
fn save_thumbnail(app: AppHandle, filename: String, bytes: Vec<u8>) -> Result<String, String> {
    let (_, thumbs_dir, _) = pinbox_dirs(&app)?;
    let safe = sanitize_filename(&filename)?;
    let full = thumbs_dir.join(safe);
    std::fs::write(&full, bytes).map_err(|e| format!("Failed to save thumbnail: {e}"))?;
    Ok(full.to_string_lossy().to_string())
}

#[tauri::command]
fn read_thumbnail(app: AppHandle, filename: String) -> Result<Vec<u8>, String> {
    let (_, thumbs_dir, _) = pinbox_dirs(&app)?;
    let safe = sanitize_filename(&filename)?;
    let full = thumbs_dir.join(safe);
    std::fs::read(&full).map_err(|e| format!("Failed to read thumbnail: {e}"))
}

#[tauri::command]
fn delete_thumbnail(app: AppHandle, filename: String) -> Result<(), String> {
    let (_, thumbs_dir, _) = pinbox_dirs(&app)?;
    let safe = sanitize_filename(&filename)?;
    let full = thumbs_dir.join(safe);
    match std::fs::remove_file(&full) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to delete thumbnail: {e}")),
    }
}

#[tauri::command]
fn read_clipboard_text(app: AppHandle) -> Option<String> {
    app.clipboard().read_text().ok().filter(|s| !s.is_empty())
}

#[tauri::command]
fn write_clipboard_text(app: AppHandle, state: State<AppState>, text: String) -> Result<(), String> {
    if let Ok(mut last) = state.last_clipboard_text.lock() {
        *last = text.clone();
    }
    if let Some(url) = metadata::extract_url_from_text(&text) {
        if let Ok(mut dismissed) = state.dismissed_url.lock() {
            *dismissed = url;
        }
    }
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("Failed to write clipboard: {e}"))
}

#[tauri::command]
fn set_dismissed_url(state: State<AppState>, url: String) {
    if let Ok(mut dismissed) = state.dismissed_url.lock() {
        *dismissed = url;
    }
}

#[tauri::command]
async fn fetch_link_metadata(url: String) -> Result<metadata::LinkMetadataResult, String> {
    metadata::fetch_link_metadata_impl(&url).await
}

#[tauri::command]
async fn fetch_url_text(
    url: String,
    user_agent: Option<String>,
    max_time_secs: Option<u64>,
) -> Result<String, String> {
    metadata::fetch_url_text_impl(&url, user_agent.as_deref(), max_time_secs.unwrap_or(9)).await
}

#[tauri::command]
async fn fetch_image_bytes(url: String) -> Result<Vec<u8>, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Invalid URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http and https URLs are supported".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(metadata::BROWSER_UA)
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
        .get(parsed)
        .header(
            reqwest::header::ACCEPT,
            "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        )
        .send()
        .await
        .map_err(|e| format!("Image download failed: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("Image download HTTP {}", resp.status()));
    }

    let bytes = resp.bytes().await.map_err(|e| format!("Image read failed: {e}"))?;
    Ok(bytes.to_vec())
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Invalid URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http and https URLs are supported".to_string());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open URL: {e}"))
}

#[tauri::command]
async fn confirm_dialog(app: AppHandle, title: String, message: String) -> Result<bool, String> {
    let ok = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNo)
        .blocking_show();
    Ok(ok)
}

#[tauri::command]
async fn export_json_dialog(
    app: AppHandle,
    default_name: String,
    content: String,
) -> Result<bool, String> {
    let file_path = app
        .dialog()
        .file()
        .set_title("Export PinBox Backup")
        .set_file_name(default_name)
        .add_filter("JSON Files", &["json"])
        .blocking_save_file();

    if let Some(fp) = file_path {
        let path = fp.into_path().map_err(|e| format!("Invalid save path: {e}"))?;
        std::fs::write(path, content).map_err(|e| format!("Export failed: {e}"))?;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn import_json_dialog(app: AppHandle) -> Result<Option<String>, String> {
    let file_path = app
        .dialog()
        .file()
        .set_title("Import PinBox Backup")
        .add_filter("JSON Files", &["json"])
        .blocking_pick_file();

    if let Some(fp) = file_path {
        let path = fp.into_path().map_err(|e| format!("Invalid file path: {e}"))?;
        let raw = std::fs::read_to_string(path).map_err(|e| format!("Failed to read backup file: {e}"))?;
        return Ok(Some(raw));
    }
    Ok(None)
}

#[tauri::command]
fn open_quick_save_popup(
    app: AppHandle,
    capture_data: serde_json::Value,
    position: Option<String>,
) -> Result<(), String> {
    let pos = position.unwrap_or_else(|| "bottom-right".to_string());
    open_quick_save_popup_internal(&app, capture_data, &pos)
}

#[tauri::command]
fn get_pending_popup_capture(state: State<AppState>) -> Option<serde_json::Value> {
    state.pending_popup.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
fn notify_link_saved(
    app: AppHandle,
    state: State<AppState>,
    link_id: String,
    url: String,
) -> Result<(), String> {
    if let Ok(mut dismissed) = state.dismissed_url.lock() {
        *dismissed = url.clone();
    }
    app.emit_to("main", "pinbox:link-saved", LinkSavedPayload { link_id, url })
        .map_err(|e| format!("Failed to emit link-saved event: {e}"))
}

#[tauri::command]
fn open_main_with_url(app: AppHandle, url: String) -> Result<(), String> {
    show_and_focus_main(&app);
    app.emit_to("main", "pinbox:open-main", OpenMainPayload { url })
        .map_err(|e| format!("Failed to emit open-main event: {e}"))
}

#[tauri::command]
fn show_clickable_notification(
    app: AppHandle,
    capture_data: serde_json::Value,
    title: String,
    body: String,
    popup_position: Option<String>,
) -> Result<(), String> {
    let pos = popup_position.unwrap_or_else(|| "bottom-right".to_string());
    show_clickable_notification_internal(app, capture_data, title, body, pos)
}

#[tauri::command]
fn get_autostart_enabled(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|e| format!("Failed to enable startup: {e}"))
    } else {
        manager.disable().map_err(|e| format!("Failed to disable startup: {e}"))
    }
}

#[tauri::command]
fn set_global_hotkey(app: AppHandle, state: State<AppState>, hotkey: String) -> Result<(), String> {
    apply_global_shortcut(&app, &hotkey)?;
    if let Ok(mut guard) = state.settings.lock() {
        guard.global_hotkey = hotkey;
    }
    Ok(())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A scheduled reminder wake-up while PinBox is already running:
            // the live watcher handles it, so don't pop the window open.
            if args.iter().any(|a| a == REMINDER_WAKE_ARG) {
                return;
            }
            show_and_focus_main(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized".into()]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        let app_clone = app.clone();
                        tauri::async_runtime::spawn(async move {
                            trigger_hotkey_capture(app_clone).await;
                        });
                    }
                })
                .build(),
        )
        .manage(AppState {
            pending_popup: Mutex::new(None),
            settings: Mutex::new(RuntimeSettings::default()),
            last_clipboard_text: Mutex::new(String::new()),
            dismissed_url: Mutex::new(String::new()),
            db_lock: Mutex::new(()),
            scheduled_wakeup: Mutex::new(-1),
        })
        .setup(|app| {
            // Load persisted settings from db.json before starting background watcher
            if let Ok((_, _, db_path)) = pinbox_dirs(app.handle()) {
                if let Ok(raw) = std::fs::read_to_string(db_path) {
                    sync_settings_from_json(&app.state::<AppState>(), &raw);
                    // Make sure the OS wake-up task matches the stored reminders
                    sync_reminder_wakeup_async(app.handle(), raw);
                }
            }

            // Register configured global hotkey (default: Ctrl+Shift+P)
            let initial_hotkey = app
                .state::<AppState>()
                .settings
                .lock()
                .map(|g| g.global_hotkey.clone())
                .unwrap_or_else(|_| "Ctrl+Shift+P".to_string());
            let _ = apply_global_shortcut(app.handle(), &initial_hotkey);

            // Initialize clipboard baseline so pre-existing clipboard text isn't auto-captured at startup
            if let Ok(initial_clip) = app.clipboard().read_text() {
                if let Ok(mut guard) = app.state::<AppState>().last_clipboard_text.lock() {
                    *guard = initial_clip;
                }
            }

            // Build system tray icon and menu
            let show_item = MenuItem::with_id(app, "SHOW", "Open PinBox", true, None::<&str>)?;
            let paste_item =
                MenuItem::with_id(app, "PASTE", "Save Clipboard Link", true, None::<&str>)?;
            let sep_item = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "QUIT", "Quit", true, None::<&str>)?;

            let tray_menu =
                Menu::with_items(app, &[&show_item, &paste_item, &sep_item, &quit_item])?;
            let tray_icon =
                tauri::image::Image::from_bytes(include_bytes!("../icons/trayIcon.png"))?;

            TrayIconBuilder::with_id("pinbox-tray")
                .icon(tray_icon)
                .tooltip("PinBox — Background Link Capture Active")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_and_focus_main(tray.app_handle());
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "SHOW" => {
                        show_and_focus_main(app);
                    }
                    "PASTE" => {
                        show_and_focus_main(app);
                        let _ = app.emit_to("main", "pinbox:tray-paste", ());
                    }
                    "QUIT" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            // Show main window unless launched silently in background with --minimized
            let start_minimized = std::env::args().any(|a| a == "--minimized" || a == REMINDER_WAKE_ARG);
            if !start_minimized {
                show_and_focus_main(app.handle());
            }

            // Start native Rust background clipboard + reminder watcher
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                background_clipboard_loop(app_handle).await;
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let should_hide = window
                        .app_handle()
                        .state::<AppState>()
                        .settings
                        .lock()
                        .map(|g| g.minimize_to_tray)
                        .unwrap_or(true);

                    if should_hide {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_storage_info,
            load_db_text,
            save_db_text,
            save_thumbnail,
            read_thumbnail,
            delete_thumbnail,
            read_clipboard_text,
            write_clipboard_text,
            set_dismissed_url,
            fetch_link_metadata,
            fetch_url_text,
            fetch_image_bytes,
            open_external_url,
            confirm_dialog,
            export_json_dialog,
            import_json_dialog,
            open_quick_save_popup,
            get_pending_popup_capture,
            notify_link_saved,
            open_main_with_url,
            show_clickable_notification,
            get_autostart_enabled,
            set_autostart_enabled,
            set_global_hotkey,
            quit_app,
        ])
        .build(tauri::generate_context!())
        .expect("error while building PinBox Tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    let keep_bg = app_handle
                        .state::<AppState>()
                        .settings
                        .lock()
                        .map(|g| g.minimize_to_tray)
                        .unwrap_or(true);
                    if keep_bg {
                        api.prevent_exit();
                    }
                }
            }
        });
}

#[cfg(test)]
mod reminder_wakeup_tests {
    use super::*;

    #[test]
    fn utc_boundary_rounds_up_to_minute() {
        // 2026-12-06T03:30:00Z = 1796527800000
        assert_eq!(epoch_ms_to_utc_boundary(1_796_527_800_000), "2026-12-06T03:30:00Z");
        assert_eq!(epoch_ms_to_utc_boundary(1_796_527_800_001), "2026-12-06T03:31:00Z");
        assert_eq!(epoch_ms_to_utc_boundary(951_782_400_000), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn picks_earliest_pending_reminder() {
        let db = serde_json::json!({"links": [
            {"remindAt": 5000},
            {"remindAt": 3000, "remindedAt": 10},
            {"remindAt": 4000, "deletedAt": 99},
            {"remindAt": 7000},
            {"remindAt": 500},
            {}
        ]});
        assert_eq!(next_pending_reminder_ms(&db, 1000), Some(5000));
        assert_eq!(next_pending_reminder_ms(&db, 9000), None);
    }
}
