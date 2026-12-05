use base64::Engine;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, Position, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

struct AppState {
    pending_popup: Mutex<Option<serde_json::Value>>,
    minimize_to_tray: Mutex<bool>,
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

fn validate_http_url(raw: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw.trim()).map_err(|_| "Invalid URL".to_string())?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        _ => Err("Only http and https URLs are supported".to_string()),
    }
}

fn show_and_focus_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn compute_popup_physical_coords(app: &AppHandle, position: &str, lw: f64, lh: f64, margin: f64) -> (i32, i32, f64) {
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

    let (phys_x, phys_y, scale) = compute_popup_physical_coords(app, position, 300.0, 104.0, 12.0);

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
        .inner_size(300.0, 104.0)
        .min_inner_size(300.0, 104.0)
        .max_inner_size(300.0, 104.0)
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
    match std::fs::read_to_string(&db_path) {
        Ok(raw) => {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(min_tray) = val
                    .get("settings")
                    .and_then(|s| s.get("minimizeToTray"))
                    .and_then(|v| v.as_bool())
                {
                    if let Ok(mut guard) = state.minimize_to_tray.lock() {
                        *guard = min_tray;
                    }
                }
            }
            Ok(Some(raw))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Failed to read db.json: {e}")),
    }
}

#[tauri::command]
fn save_db_text(app: AppHandle, state: State<AppState>, content: String) -> Result<(), String> {
    let (_, _, db_path) = pinbox_dirs(&app)?;
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
        if let Some(min_tray) = val
            .get("settings")
            .and_then(|s| s.get("minimizeToTray"))
            .and_then(|v| v.as_bool())
        {
            if let Ok(mut guard) = state.minimize_to_tray.lock() {
                *guard = min_tray;
            }
        }
    }
    std::fs::write(&db_path, content).map_err(|e| format!("Failed to write db.json: {e}"))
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
fn write_clipboard_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("Failed to write clipboard: {e}"))
}

#[tauri::command]
async fn fetch_url_text(
    url: String,
    user_agent: Option<String>,
    max_time_secs: Option<u64>,
) -> Result<String, String> {
    let parsed = validate_http_url(&url)?;
    let timeout = Duration::from_secs(max_time_secs.unwrap_or(9).clamp(2, 30));
    let ua = user_agent.unwrap_or_else(|| BROWSER_UA.to_string());

    let client = reqwest::Client::builder()
        .timeout(timeout)
        .user_agent(ua)
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
        .get(parsed)
        .header(
            reqwest::header::ACCEPT,
            "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        )
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| format!("Request failed: {e}"))?;

    resp.text().await.map_err(|e| format!("Failed reading body: {e}"))
}

#[tauri::command]
async fn fetch_image_bytes(url: String) -> Result<Vec<u8>, String> {
    let parsed = validate_http_url(&url)?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent(BROWSER_UA)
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
    let parsed = validate_http_url(&url)?;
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
async fn export_json_dialog(app: AppHandle, default_name: String, content: String) -> Result<bool, String> {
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
fn notify_link_saved(app: AppHandle, link_id: String, url: String) -> Result<(), String> {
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
$timer.Interval = 8500
$timer.add_Tick({{
  $timer.Stop()
  $ctx.ExitThread()
}})
$timer.Start()
$ni.ShowBalloonTip(8000, $t, $b, [System.Windows.Forms.ToolTipIcon]::Info)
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
                    let _ = open_quick_save_popup_internal(&app, capture_data, &pos);
                }
            }
        });
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (title, body);
        open_quick_save_popup_internal(&app, capture_data, &pos)
    }
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            pending_popup: Mutex::new(None),
            minimize_to_tray: Mutex::new(false),
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "SHOW", "Open PinBox", true, None::<&str>)?;
            let paste_item = MenuItem::with_id(app, "PASTE", "Save Clipboard Link", true, None::<&str>)?;
            let sep_item = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "QUIT", "Quit", true, None::<&str>)?;

            let tray_menu = Menu::with_items(app, &[&show_item, &paste_item, &sep_item, &quit_item])?;
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/trayIcon.png"))?;

            TrayIconBuilder::with_id("pinbox-tray")
                .icon(tray_icon)
                .tooltip("PinBox — Desktop Link Organizer")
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

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let should_hide = window
                        .app_handle()
                        .state::<AppState>()
                        .minimize_to_tray
                        .lock()
                        .map(|g| *g)
                        .unwrap_or(false);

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
            quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running PinBox Tauri application");
}
