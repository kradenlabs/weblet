use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Webview};

use super::caller_ok;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(super) enum ExtensionRequest {
    List,
    Install { folder: PathBuf },
    SetEnabled { id: String, enabled: bool },
    Remove { id: String },
}

#[derive(Serialize)]
pub(super) struct BrowserExtension {
    id: String,
    name: String,
    enabled: bool,
}

#[tauri::command]
pub(super) async fn manage_extensions(
    caller: Webview,
    app: AppHandle,
    request: ExtensionRequest,
) -> Result<Vec<BrowserExtension>, String> {
    caller_ok(&caller)?;
    #[cfg(windows)]
    return windows::manage(app, request).await;
    #[cfg(not(windows))]
    {
        let _ = (app, request);
        Err("Browser extensions require WebView2 on Windows.".into())
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::{browsing_webview, err};
    use tauri::async_runtime::{channel, Sender};
    use tauri::{LogicalPosition, LogicalSize, Manager, Position, Size, WebviewUrl};
    use webview2_com::{
        take_pwstr, BrowserExtensionEnableCompletedHandler, BrowserExtensionRemoveCompletedHandler,
        Microsoft::Web::WebView2::Win32::*, ProfileAddBrowserExtensionCompletedHandler,
        ProfileGetBrowserExtensionsCompletedHandler,
    };
    use windows_core::{Interface, HSTRING, PCWSTR};

    type Reply = Result<Vec<BrowserExtension>, String>;

    pub(super) async fn manage(app: AppHandle, request: ExtensionRequest) -> Reply {
        if let ExtensionRequest::Install { folder } = &request {
            if !folder.is_absolute() || !folder.join("manifest.json").is_file() {
                return Err("Enter the full path to a folder containing manifest.json.".into());
            }
        }

        // The manager can open even when all tabs are on the new-tab page.
        // Its view shares the browsing profile and stays outside the window.
        const LABEL: &str = "extension-profile";
        let page = match app.get_webview(LABEL) {
            Some(page) => page,
            None => {
                let window = app
                    .get_window("main")
                    .ok_or_else(|| "Weblet's window was closed.".to_string())?;
                let blank = "about:blank".parse().map_err(err)?;
                let builder = browsing_webview(&app, LABEL.into(), WebviewUrl::External(blank))?
                    .on_navigation(|url| url.as_str() == "about:blank")
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
                let page = window
                    .add_child(
                        builder,
                        Position::Logical(LogicalPosition::new(-10.0, -10.0)),
                        Size::Logical(LogicalSize::new(1.0, 1.0)),
                    )
                    .map_err(err)?;
                page.hide().map_err(err)?;
                page
            }
        };

        let (send, mut receive) = channel(1);
        page.with_webview(move |platform| {
            let result = unsafe {
                platform
                    .controller()
                    .CoreWebView2()
                    .map_err(err)
                    .and_then(|core| {
                        let core: ICoreWebView2_13 = core.cast().map_err(err)?;
                        let profile: ICoreWebView2Profile7 =
                            core.Profile().map_err(err)?.cast().map_err(|_| {
                                "Update the WebView2 Runtime to manage extensions.".to_string()
                            })?;
                        start_request(&profile, request, send.clone())
                    })
            };
            if let Err(error) = result {
                let _ = send.try_send(Err(error));
            }
        })
        .map_err(err)?;

        receive
            .recv()
            .await
            .unwrap_or_else(|| Err("The browser profile was closed.".into()))
    }

    fn start_request(
        profile: &ICoreWebView2Profile7,
        request: ExtensionRequest,
        send: Sender<Reply>,
    ) -> Result<(), String> {
        if let ExtensionRequest::Install { folder } = request {
            let folder = HSTRING::from(folder.as_os_str());
            let done =
                ProfileAddBrowserExtensionCompletedHandler::create(Box::new(move |result, _| {
                    let _ = send.try_send(result.map(|()| Vec::new()).map_err(err));
                    Ok(())
                }));
            return unsafe { profile.AddBrowserExtension(PCWSTR(folder.as_ptr()), &done) }
                .map_err(err);
        }

        let done = ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(
            move |result, extensions| {
                let reply = result.map_err(err).and_then(|()| {
                    let extensions = extensions
                        .ok_or_else(|| "Could not read browser extensions.".to_string())?;
                    handle_list(&extensions, request, send.clone())
                });
                match reply {
                    Ok(Some(items)) => {
                        let _ = send.try_send(Ok(items));
                    }
                    Ok(None) => {}
                    Err(error) => {
                        let _ = send.try_send(Err(error));
                    }
                }
                Ok(())
            },
        ));
        unsafe { profile.GetBrowserExtensions(&done) }.map_err(err)
    }

    fn handle_list(
        extensions: &ICoreWebView2BrowserExtensionList,
        request: ExtensionRequest,
        send: Sender<Reply>,
    ) -> Result<Option<Vec<BrowserExtension>>, String> {
        let target = match &request {
            ExtensionRequest::SetEnabled { id, .. } | ExtensionRequest::Remove { id } => Some(id),
            _ => None,
        };
        let mut count = 0;
        unsafe { extensions.Count(&mut count) }.map_err(err)?;
        let mut items = Vec::new();
        for index in 0..count {
            let extension = unsafe { extensions.GetValueAtIndex(index) }.map_err(err)?;
            let mut id = Default::default();
            unsafe { extension.Id(&mut id) }.map_err(err)?;
            let id = take_pwstr(id);
            if let Some(target) = target {
                if *target == id {
                    change_extension(&extension, request, send)?;
                    return Ok(None);
                }
                continue;
            }
            let mut name = Default::default();
            let mut enabled = Default::default();
            unsafe { extension.Name(&mut name) }.map_err(err)?;
            let name = take_pwstr(name);
            unsafe { extension.IsEnabled(&mut enabled) }.map_err(err)?;
            items.push(BrowserExtension {
                id,
                name,
                enabled: enabled.as_bool(),
            });
        }
        if target.is_some() {
            return Err("This extension is no longer installed.".into());
        }
        Ok(Some(items))
    }

    fn change_extension(
        extension: &ICoreWebView2BrowserExtension,
        request: ExtensionRequest,
        send: Sender<Reply>,
    ) -> Result<(), String> {
        let complete = Box::new(move |result: windows_core::Result<()>| {
            let _ = send.try_send(result.map(|()| Vec::new()).map_err(err));
            Ok(())
        });
        match request {
            ExtensionRequest::SetEnabled { enabled, .. } => {
                let done = BrowserExtensionEnableCompletedHandler::create(complete);
                unsafe { extension.Enable(enabled, &done) }.map_err(err)
            }
            ExtensionRequest::Remove { .. } => {
                let done = BrowserExtensionRemoveCompletedHandler::create(complete);
                unsafe { extension.Remove(&done) }.map_err(err)
            }
            _ => unreachable!("only extension changes have a target"),
        }
    }
}
