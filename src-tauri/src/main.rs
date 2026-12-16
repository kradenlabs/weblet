#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Weblet — a small, quiet browser.
//!
//! The window's own webview is the browser chrome (tabs, address bar, new tab
//! page). Every website runs in a separate Tauri child webview layered over the
//! content area. Only the `main` webview has capabilities, so pages cannot call
//! into the application.

mod extensions;

use std::sync::Mutex;
use tauri::webview::{NewWindowResponse, WebviewBuilder};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Position, Rect, Size, Webview, WebviewUrl,
};
use url::Url;

/// The radius used for the website viewport, in logical pixels.
const PAGE_RADIUS: f64 = 13.0;

#[derive(Default)]
struct ActivePage(Mutex<Option<String>>);

/// A rectangle the chrome wants to draw on top of the page webview. Its
/// coordinates are relative to the page viewport. The native page window is
/// clipped around it so the trusted chrome shows through.
#[derive(Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct OverlayClip {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    radius: Option<f64>,
}

impl OverlayClip {
    fn sane(self) -> Option<Self> {
        if [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite())
            && self.width > 0.0
            && self.height > 0.0
            && self.width <= 20_000.0
            && self.height <= 20_000.0
        {
            Some(self)
        } else {
            None
        }
    }
}

fn err<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn caller_ok(caller: &Webview) -> Result<(), String> {
    if caller.label() == "main" {
        Ok(())
    } else {
        Err("Only Weblet's interface can do that.".into())
    }
}

fn tab_label(id: &str) -> Result<String, String> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid tab.".into());
    }
    Ok(format!("page-{id}"))
}

fn web_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let Some(host) = url
        .host_str()
        .map(|host| host.trim_end_matches('.').to_ascii_lowercase())
    else {
        return false;
    };
    // Never let a page navigate into Tauri's own origins.
    !matches!(
        host.as_str(),
        "tauri.localhost" | "ipc.localhost" | "asset.localhost"
    )
}

/// Turns typed text into a destination. Bare hosts get https, anything else
/// becomes a DuckDuckGo search. Only http(s) is ever returned.
fn destination(input: &str) -> Result<Url, String> {
    let text = input.trim();
    if text.is_empty() || text.len() > 8192 {
        return Err("Enter an address or search terms.".into());
    }

    if text.chars().any(char::is_whitespace) {
        return search_url(text);
    }

    if let Ok(url) = Url::parse(text) {
        if web_url(&url) {
            return Ok(url);
        }
        // `example.com:8080` parses as a scheme, so try it as a host:port.
        if !text.contains("://") {
            if let Ok(guess) = Url::parse(&format!("https://{text}")) {
                if web_url(&guess) {
                    return Ok(guess);
                }
            }
        }
        return Err("Weblet opens HTTP and HTTPS pages only.".into());
    }

    if text.contains('.') || text == "localhost" || text.starts_with("localhost:") {
        if let Ok(guess) = Url::parse(&format!("https://{text}")) {
            if web_url(&guess) {
                return Ok(guess);
            }
        }
    }

    search_url(text)
}

fn search_url(text: &str) -> Result<Url, String> {
    let mut url = Url::parse("https://duckduckgo.com/").map_err(err)?;
    url.query_pairs_mut().append_pair("q", text);
    Ok(url)
}

fn bounds(x: f64, y: f64, width: f64, height: f64) -> Result<Rect, String> {
    if ![x, y, width, height].iter().all(|value| value.is_finite())
        || x < -16.0
        || y < -16.0
        || width < 1.0
        || height < 1.0
        || width > 20_000.0
        || height > 20_000.0
    {
        return Err("Invalid page size.".into());
    }

    Ok(Rect {
        position: Position::Logical(LogicalPosition::new(x, y)),
        size: Size::Logical(LogicalSize::new(width, height)),
    })
}

/// Sends a small, allow-listed event to the trusted chrome webview. The payload
/// is JSON produced by serde, never raw input.
fn tell_chrome(app: &AppHandle, event: &str, payload: serde_json::Value) {
    if let Some(chrome) = app.get_webview("main") {
        let event = serde_json::to_string(event).unwrap_or_else(|_| "\"weblet\"".to_string());
        let _ = chrome.eval(format!(
            "window.dispatchEvent(new CustomEvent({event},{{detail:{payload}}}))"
        ));
    }
}

fn active_label(app: &AppHandle) -> Result<String, String> {
    app.state::<ActivePage>()
        .0
        .lock()
        .map_err(|_| "Weblet is busy.".to_string())?
        .clone()
        .ok_or_else(|| "Open a page first.".to_string())
}

fn browsing_webview(
    app: &AppHandle,
    label: String,
    url: WebviewUrl,
) -> Result<WebviewBuilder<tauri::Wry>, String> {
    let data_dir = app.path().app_local_data_dir().map_err(err)?.join("profile");
    let builder = WebviewBuilder::new(label, url)
        .data_directory(data_dir)
        .disable_drag_drop_handler();
    #[cfg(windows)]
    let builder = builder.browser_extensions_enabled(true);
    Ok(builder)
}

#[tauri::command]
async fn show_page(
    caller: Webview,
    app: AppHandle,
    tab_id: String,
    address: String,
    navigate: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    clip: Option<OverlayClip>,
) -> Result<(), String> {
    caller_ok(&caller)?;
    let url = destination(&address)?;
    let rect = bounds(x, y, width, height)?;
    let clip = clip.and_then(OverlayClip::sane);
    let label = tab_label(&tab_id)?;

    // Hide the previously visible page before bringing another one forward.
    let previous = app
        .state::<ActivePage>()
        .0
        .lock()
        .map_err(|_| "Weblet is busy.".to_string())?
        .clone();
    if let Some(previous) = previous {
        if previous != label {
            if let Some(page) = app.get_webview(&previous) {
                let _ = page.hide();
            }
        }
    }
    *app
        .state::<ActivePage>()
        .0
        .lock()
        .map_err(|_| "Weblet is busy.".to_string())? = Some(label.clone());

    if let Some(page) = app.get_webview(&label) {
        page.set_bounds(rect).map_err(err)?;
        page.show().map_err(err)?;
        if navigate {
            page.navigate(url).map_err(err)?;
        }
        #[cfg(windows)]
        shape_webview(&page, PAGE_RADIUS, clip).map_err(err)?;
        let _ = page.set_focus();
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "Weblet's window was closed.".to_string())?;

    let tab_for_url = tab_id.clone();
    let tab_for_title = tab_id.clone();
    let tab_for_load = tab_id.clone();
    let app_for_url = app.clone();
    let app_for_popup = app.clone();

    let builder = browsing_webview(&app, label, WebviewUrl::External(url))?
        .on_navigation(move |target| {
            if !web_url(target) {
                return false;
            }
            tell_chrome(
                &app_for_url,
                "weblet:url",
                serde_json::json!({
                    "tabId": tab_for_url,
                    "url": target.to_string(),
                }),
            );
            true
        })
        .on_new_window(move |target, _| {
            if web_url(&target) {
                tell_chrome(
                    &app_for_popup,
                    "weblet:open-url",
                    serde_json::json!({ "url": target.to_string() }),
                );
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |page, title| {
            let title: String = title.chars().take(200).collect();
            tell_chrome(
                page.app_handle(),
                "weblet:title",
                serde_json::json!({
                    "tabId": tab_for_title,
                    "title": title,
                }),
            );
        })
        .on_page_load(move |page, payload| {
            let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
            let url = page.url().ok().map(|url| url.to_string()).unwrap_or_default();
            tell_chrome(
                page.app_handle(),
                "weblet:page",
                serde_json::json!({
                    "tabId": tab_for_load,
                    "loading": loading,
                    "url": url,
                }),
            );
        });

    let page = window
        .add_child(
            builder,
            Position::Logical(LogicalPosition::new(x, y)),
            Size::Logical(LogicalSize::new(width, height)),
        )
        .map_err(err)?;

    #[cfg(windows)]
    {
        shape_webview(&page, PAGE_RADIUS, clip).map_err(err)?;
        watch_shortcuts(&page, app.clone()).map_err(err)?;
        watch_history(&page, tab_id.clone()).map_err(err)?;
    }

    let _ = page.set_focus();
    Ok(())
}

#[tauri::command]
fn hide_page(caller: Webview, app: AppHandle) -> Result<(), String> {
    caller_ok(&caller)?;
    let active_state = app.state::<ActivePage>();
    let mut active = active_state
        .0
        .lock()
        .map_err(|_| "Weblet is busy.".to_string())?;
    if let Some(label) = active.take() {
        if let Some(page) = app.get_webview(&label) {
            page.hide().map_err(err)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn close_page(caller: Webview, app: AppHandle, tab_id: String) -> Result<(), String> {
    caller_ok(&caller)?;
    let label = tab_label(&tab_id)?;
    if let Some(page) = app.get_webview(&label) {
        page.close().map_err(err)?;
    }
    let active_state = app.state::<ActivePage>();
    let mut active = active_state
        .0
        .lock()
        .map_err(|_| "Weblet is busy.".to_string())?;
    if active.as_deref() == Some(label.as_str()) {
        *active = None;
    }
    Ok(())
}

#[tauri::command]
fn set_bounds(
    caller: Webview,
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    clip: Option<OverlayClip>,
) -> Result<(), String> {
    caller_ok(&caller)?;
    let rect = bounds(x, y, width, height)?;
    let clip = clip.and_then(OverlayClip::sane);
    let active = app
        .state::<ActivePage>()
        .0
        .lock()
        .map_err(|_| "Weblet is busy.".to_string())?
        .clone();
    if let Some(label) = active {
        if let Some(page) = app.get_webview(&label) {
            page.set_bounds(rect).map_err(err)?;
            #[cfg(windows)]
            shape_webview(&page, PAGE_RADIUS, clip).map_err(err)?;
        }
    }
    Ok(())
}

#[tauri::command]
fn page_back(caller: Webview, app: AppHandle) -> Result<(), String> {
    caller_ok(&caller)?;
    let label = active_label(&app)?;
    let page = app
        .get_webview(&label)
        .ok_or_else(|| "Open a page first.".to_string())?;
    page.eval("history.back()").map_err(err)
}

#[tauri::command]
fn page_forward(caller: Webview, app: AppHandle) -> Result<(), String> {
    caller_ok(&caller)?;
    let label = active_label(&app)?;
    let page = app
        .get_webview(&label)
        .ok_or_else(|| "Open a page first.".to_string())?;
    page.eval("history.forward()").map_err(err)
}

/// Clips the website webview into a soft rounded viewport on Windows, and cuts
/// a hole wherever the chrome needs to draw over it (menu, dialog, toast). The
/// hole lets pointer input reach the chrome as well as pixels.
#[cfg(windows)]
fn shape_webview(
    page: &Webview,
    radius: f64,
    clip: Option<OverlayClip>,
) -> tauri::Result<()> {
    use std::ffi::c_void;

    type Handle = *mut c_void;

    #[repr(C)]
    struct WinRect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetClientRect(hwnd: Handle, rect: *mut WinRect) -> i32;
        fn SetWindowRgn(hwnd: Handle, region: Handle, redraw: i32) -> i32;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn CreateRectRgn(left: i32, top: i32, right: i32, bottom: i32) -> Handle;
        fn CreateRoundRectRgn(left: i32, top: i32, right: i32, bottom: i32, w: i32, h: i32)
            -> Handle;
        fn CombineRgn(dest: Handle, first: Handle, second: Handle, mode: i32) -> i32;
        fn DeleteObject(object: Handle) -> i32;
    }

    // RGN_DIFF: the hole is subtracted from the page region.
    const RGN_DIFF: i32 = 4;

    let scale = page.window().scale_factor()?;

    let _ = page.with_webview(move |platform| unsafe {
        let mut parent = Default::default();
        if platform.controller().ParentWindow(&mut parent).is_err() {
            return;
        }
        let hwnd = parent.0 as Handle;
        if hwnd.is_null() {
            return;
        }

        let mut client = WinRect {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetClientRect(hwnd, &mut client) == 0 {
            return;
        }

        let px = |value: f64| (value * scale).round() as i32;
        let diameter = px((radius * 2.0).max(0.0));
        let region = if diameter > 0 {
            CreateRoundRectRgn(0, 0, client.right, client.bottom, diameter, diameter)
        } else {
            CreateRectRgn(0, 0, client.right, client.bottom)
        };
        if region.is_null() {
            return;
        }

        if let Some(clip) = clip {
            let left = px(clip.x);
            let top = px(clip.y);
            let right = px(clip.x + clip.width);
            let bottom = px(clip.y + clip.height);
            if right > left && bottom > top {
                let hole_diameter = px(clip.radius.unwrap_or(0.0).clamp(0.0, 32.0) * 2.0);
                let hole = if hole_diameter > 0 {
                    CreateRoundRectRgn(left, top, right, bottom, hole_diameter, hole_diameter)
                } else {
                    CreateRectRgn(left, top, right, bottom)
                };
                if !hole.is_null() {
                    CombineRgn(region, region, hole, RGN_DIFF);
                    DeleteObject(hole);
                }
            }
        }

        // Windows owns the region only when SetWindowRgn succeeds.
        if SetWindowRgn(hwnd, region, 1) == 0 {
            DeleteObject(region);
        }
    });

    Ok(())
}

/// Reports whether the page can go back or forward so the chrome's arrows stay
/// honest, including after redirects and same-document navigation.
#[cfg(windows)]
fn watch_history(page: &Webview, tab_id: String) -> tauri::Result<()> {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::*, NavigationCompletedEventHandler,
        SourceChangedEventHandler,
    };

    let app = page.app_handle().clone();

    let _ = page.with_webview(move |platform| unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };

        let report = |core: &ICoreWebView2, app: &AppHandle, tab_id: &str| {
            let mut back = Default::default();
            let mut forward = Default::default();
            let _ = core.CanGoBack(&mut back);
            let _ = core.CanGoForward(&mut forward);
            tell_chrome(
                app,
                "weblet:history",
                serde_json::json!({
                    "tabId": tab_id,
                    "canBack": back.as_bool(),
                    "canForward": forward.as_bool(),
                }),
            );
        };

        let nav_app = app.clone();
        let nav_tab = tab_id.clone();
        let nav_handler = NavigationCompletedEventHandler::create(Box::new(move |sender, _| {
            if let Some(core) = sender {
                report(&core, &nav_app, &nav_tab);
            }
            Ok(())
        }));
        let mut nav_token = 0;
        let _ = core.add_NavigationCompleted(&nav_handler, &mut nav_token);

        let source_app = app;
        let source_tab = tab_id;
        let source_handler = SourceChangedEventHandler::create(Box::new(move |sender, _| {
            if let Some(core) = sender {
                report(&core, &source_app, &source_tab);
            }
            Ok(())
        }));
        let mut source_token = 0;
        let _ = core.add_SourceChanged(&source_handler, &mut source_token);
    });

    Ok(())
}

/// Intercepts the familiar browser shortcuts while a website webview has
/// focus, then forwards a small allow-listed action to the chrome.
#[cfg(windows)]
fn watch_shortcuts(page: &Webview, app: AppHandle) -> tauri::Result<()> {
    use webview2_com::{
        AcceleratorKeyPressedEventHandler, FocusChangedEventHandler,
        Microsoft::Web::WebView2::Win32::*,
    };

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetKeyState(key: i32) -> i16;
    }

    let _ = page.with_webview(move |platform| unsafe {
        let controller = platform.controller();
        let app = app.clone();

        // When the page takes focus, the chrome should drop transient UI
        // (address selection, menus, dialogs) and show the real address again.
        let focus_app = app.clone();
        let focus = FocusChangedEventHandler::create(Box::new(move |_, _| {
            let app = focus_app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(chrome) = app.get_webview("main") {
                    let _ = chrome.eval(
                        "window.dispatchEvent(new CustomEvent('weblet:page-focus'))",
                    );
                }
            });
            Ok(())
        }));
        let mut focus_token = 0;
        let _ = controller.add_GotFocus(&focus, &mut focus_token);

        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };

            let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
            args.KeyEventKind(&mut kind)?;
            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN {
                return Ok(());
            }

            let mut key = 0u32;
            args.VirtualKey(&mut key)?;

            let ctrl = GetKeyState(0x11) < 0;
            let alt = GetKeyState(0x12) < 0;
            let shift = GetKeyState(0x10) < 0;

            let action: Option<String> = if ctrl && !alt {
                match key {
                    0xBC => Some("settings".into()),  // Ctrl+Comma
                    0x4C => Some("address".into()),   // Ctrl+L
                    0x54 => Some("new-tab".into()),   // Ctrl+T
                    0x57 => Some("close-tab".into()), // Ctrl+W
                    0x52 => Some("reload".into()),    // Ctrl+R
                    0x09 => Some(if shift {
                        "prev-tab".into()
                    } else {
                        "next-tab".into()
                    }),
                    0x31..=0x39 => Some(format!("tab-{}", key - 0x30)),
                    _ => None,
                }
            } else if alt && !ctrl {
                match key {
                    0x25 => Some("back".into()),    // Alt+Left
                    0x27 => Some("forward".into()), // Alt+Right
                    _ => None,
                }
            } else if !ctrl && !alt && key == 0x74 {
                Some("reload".into()) // F5
            } else {
                None
            };

            let Some(action) = action else { return Ok(()) };
            args.SetHandled(true)?;

            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Some(chrome) = app.get_webview("main") {
                    if action == "settings"
                        || action == "address"
                        || action == "new-tab"
                        || action == "close-tab"
                        || action == "next-tab"
                        || action == "prev-tab"
                        || action.starts_with("tab-")
                    {
                        let _ = chrome.set_focus();
                    }
                    let payload = serde_json::json!({ "action": action }).to_string();
                    let _ = chrome.eval(format!(
                        "window.dispatchEvent(new CustomEvent('weblet:shortcut',{{detail:{payload}}}))"
                    ));
                }
            });

            Ok(())
        }));

        let mut token = 0;
        let _ = controller.add_AcceleratorKeyPressed(&handler, &mut token);
    });

    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(ActivePage::default())
        .invoke_handler(tauri::generate_handler![
            show_page,
            hide_page,
            close_page,
            set_bounds,
            page_back,
            page_forward,
            extensions::manage_extensions
        ])
        .run(tauri::generate_context!())
        .expect("Weblet could not start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_and_searches() {
        assert_eq!(
            destination("example.org").unwrap().host_str(),
            Some("example.org")
        );
        assert_eq!(
            destination("example.org").unwrap().scheme(),
            "https"
        );
        assert_eq!(
            destination("localhost:3000").unwrap().host_str(),
            Some("localhost")
        );
        assert_eq!(
            destination("quiet morning").unwrap().host_str(),
            Some("duckduckgo.com")
        );
        assert_eq!(
            destination("quiet morning")
                .unwrap()
                .query_pairs()
                .find(|(key, _)| key == "q")
                .map(|(_, value)| value.into_owned()),
            Some("quiet morning".into())
        );
    }

    #[test]
    fn blocks_other_schemes_and_tauri_origins() {
        for input in [
            "file:///C:/Windows/system.ini",
            "javascript:alert(1)",
            "ftp://example.com",
            "https://user:pass@example.com",
            "https://tauri.localhost",
            "https://ipc.localhost",
        ] {
            assert!(destination(input).is_err(), "{input}");
        }
    }

    #[test]
    fn tab_labels_are_safe() {
        assert!(tab_label("abc123").is_ok());
        assert!(tab_label("../main").is_err());
        assert!(tab_label("").is_err());
    }
}
