//! The in-app browser's native WebView (dev-server and external pages): the
//! bridge to the Kotlin `NativeBrowserPlugin`. Its events are re-emitted as
//! `nb://event`, and the ports its pages ask for are tunnelled here. Elsewhere
//! `nb_available` says no and the UI keeps its iframe.

use serde::{Deserialize, Serialize};
use tauri::plugin::TauriPlugin;
use tauri::{Manager, State, Wry};

/// Fractions (0..1) of the main webview's size, so no density or zoom maths.
#[derive(Clone, Copy, Deserialize, Serialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Clone)]
pub struct NativeBrowser {
    #[cfg(target_os = "android")]
    handle: tauri::plugin::PluginHandle<Wry>,
}

/// Arguments of a plugin command; `owner` is the mounted browser asking, the plugin ignores all but the current one.
#[derive(Default, Serialize)]
struct Payload {
    owner: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    clear: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bounds: Option<Bounds>,
    #[serde(skip_serializing_if = "Option::is_none")]
    visible: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<String>,
}

#[cfg(target_os = "android")]
#[derive(Deserialize)]
struct FreezeReply {
    data: Option<String>,
}

impl NativeBrowser {
    fn run(&self, command: &str, payload: Payload) -> Result<(), String> {
        #[cfg(target_os = "android")]
        return self.handle.run_mobile_plugin::<()>(command, payload).map_err(|e| e.to_string());
        #[cfg(not(target_os = "android"))]
        {
            let _ = (command, payload);
            Err("the native browser is not available here".to_string())
        }
    }
}

#[tauri::command]
pub fn nb_available() -> bool {
    cfg!(target_os = "android")
}

// `(async)`: the plugin calls block until the UI thread has done the work.
#[tauri::command(async)]
pub fn nb_open(browser: State<'_, NativeBrowser>, owner: String, url: String, clear: bool, bounds: Bounds, visible: bool) -> Result<(), String> {
    browser.run("open", Payload { owner, url: Some(url), clear: Some(clear), bounds: Some(bounds), visible: Some(visible), ..Default::default() })
}

#[tauri::command(async)]
pub fn nb_bounds(browser: State<'_, NativeBrowser>, owner: String, bounds: Bounds) -> Result<(), String> {
    browser.run("bounds", Payload { owner, bounds: Some(bounds), ..Default::default() })
}

#[tauri::command(async)]
pub fn nb_visible(browser: State<'_, NativeBrowser>, owner: String, visible: bool) -> Result<(), String> {
    browser.run("visible", Payload { owner, visible: Some(visible), ..Default::default() })
}

/// A `data:image/jpeg` URL of what the view shows, to draw HTML over it.
#[tauri::command(async)]
pub fn nb_freeze(browser: State<'_, NativeBrowser>, owner: String) -> Option<String> {
    #[cfg(target_os = "android")]
    return browser.handle.run_mobile_plugin::<FreezeReply>("freeze", Payload { owner, ..Default::default() }).ok().and_then(|r| r.data);
    #[cfg(not(target_os = "android"))]
    {
        let _ = (browser, owner);
        None
    }
}

#[tauri::command(async)]
pub fn nb_go(browser: State<'_, NativeBrowser>, owner: String, action: String) -> Result<(), String> {
    browser.run("go", Payload { owner, action: Some(action), ..Default::default() })
}

#[tauri::command(async)]
pub fn nb_close(browser: State<'_, NativeBrowser>, owner: String) -> Result<(), String> {
    browser.run("close", Payload { owner, ..Default::default() })
}

/// A page asked for a port that has no tunnel yet; its request waits for `portReady`.
#[cfg(any(target_os = "android", test))]
#[derive(Deserialize)]
struct PortQuestion {
    owner: String,
    port: u16,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct PortReply {
    port: u16,
    ok: bool,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct ListenerPayload {
    event: &'static str,
    handler: tauri::ipc::Channel<serde_json::Value>,
}

/// A channel the plugin sends JSON to. It runs on the plugin's thread (often the UI one), so `on` must not block.
#[cfg(target_os = "android")]
fn channel(on: impl Fn(String) + Send + Sync + 'static) -> tauri::ipc::Channel<serde_json::Value> {
    tauri::ipc::Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            on(json);
        }
        Ok(())
    })
}

#[cfg(target_os = "android")]
async fn answer_port(app: tauri::AppHandle<Wry>, question: PortQuestion) {
    use std::sync::Arc;
    use tauri::Emitter;
    let PortQuestion { owner, port } = question;
    let remote = Arc::clone(&app.state::<Arc<crate::state::Remote>>());
    let tunnels = Arc::clone(&app.state::<Arc<crate::tunnel::Tunnels>>());
    let local = crate::tunnel::open_tunnel(&remote, &tunnels, port, false).await.ok();
    if let Some(local) = local {
        let _ = app.emit("nb://event", serde_json::json!({ "owner": owner, "type": "port", "port": port, "local": local }));
    }
    // The page asked for that number: a tunnel on another one is of no use to it.
    let reply = PortReply { port, ok: local == Some(port) };
    let handle = app.state::<NativeBrowser>().handle.clone();
    let _ = tauri::async_runtime::spawn_blocking(move || handle.run_mobile_plugin::<()>("portReady", reply)).await;
}

pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::<Wry>::new("native-browser")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Emitter;
                let handle = api.register_android_plugin("com.maxmoffa.flowcode.mobile", "NativeBrowserPlugin")?;
                let events = app.clone();
                let ports = app.clone();
                let listeners = [
                    (
                        "event",
                        channel(move |json| {
                            if let Ok(payload) = serde_json::from_str::<serde_json::Value>(&json) {
                                let _ = events.emit("nb://event", payload);
                            }
                        }),
                    ),
                    (
                        "port",
                        channel(move |json| {
                            if let Ok(question) = serde_json::from_str::<PortQuestion>(&json) {
                                tauri::async_runtime::spawn(answer_port(ports.clone(), question));
                            }
                        }),
                    ),
                ];
                for (event, handler) in listeners {
                    handle.run_mobile_plugin::<()>("registerListener", ListenerPayload { event, handler }).map_err(|e| e.to_string())?;
                }
                app.manage(NativeBrowser { handle });
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(NativeBrowser {});
            }
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_carries_only_what_the_command_needs() {
        let json = serde_json::to_string(&Payload { owner: "a".into(), visible: Some(false), ..Default::default() }).unwrap();
        assert_eq!(json, r#"{"owner":"a","visible":false}"#);
    }

    #[test]
    fn port_question_parses_and_rejects_bad_ports() {
        let question: PortQuestion = serde_json::from_str(r#"{"owner":"a","port":5173}"#).unwrap();
        assert_eq!((question.owner.as_str(), question.port), ("a", 5173));
        assert!(serde_json::from_str::<PortQuestion>(r#"{"owner":"a","port":70000}"#).is_err());
    }
}
