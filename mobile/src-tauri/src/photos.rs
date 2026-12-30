//! The phone's recent pictures for the composer's "+" drawer, and the image
//! viewer's save and share: the bridge to the Kotlin `PhotosPlugin`. Elsewhere
//! the calls fail (and the strip hides itself).

use tauri::plugin::TauriPlugin;
use tauri::{Manager, State, Wry};

#[derive(Clone)]
pub struct Photos {
    #[cfg(target_os = "android")]
    handle: tauri::plugin::PluginHandle<Wry>,
}

#[cfg(target_os = "android")]
#[derive(serde::Serialize)]
struct RecentPayload {
    limit: u32,
}

#[cfg(target_os = "android")]
#[derive(serde::Serialize)]
struct ImagePayload {
    id: String,
}

#[cfg(target_os = "android")]
#[derive(serde::Serialize)]
struct FilePayload {
    name: String,
    mime: String,
    data: String,
}

impl Photos {
    /// Opens Android's share sheet with `text` as a file called `name`.
    pub fn share_text(&self, name: &str, text: &str) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            use base64::Engine;
            let data = base64::engine::general_purpose::STANDARD.encode(text);
            let payload = FilePayload { name: name.into(), mime: "text/plain".into(), data };
            self.handle.run_mobile_plugin::<serde_json::Value>("textShare", payload).map(|_| ()).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = (name, text);
            Err("sharing is not available here".to_string())
        }
    }
}

#[cfg(not(target_os = "android"))]
const UNSUPPORTED: &str = "recent photos are not available here";
#[cfg(not(target_os = "android"))]
const UNSUPPORTED_FILES: &str = "saving and sharing pictures is not available here";

// `(async)`: the plugin calls block (the permission one until the user answers).
/// `{ granted }` once the user has answered Android's photos dialog.
#[tauri::command(async)]
pub fn photos_permission(photos: State<'_, Photos>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return photos.handle.run_mobile_plugin::<serde_json::Value>("photosPermission", ()).map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    {
        let _ = photos;
        Err(UNSUPPORTED.to_string())
    }
}

/// `{ granted, items: [{ id, thumb }] }`, newest first; `thumb` is a small JPEG in base64.
#[tauri::command(async)]
pub fn recent_images(photos: State<'_, Photos>, limit: Option<u32>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return photos.handle.run_mobile_plugin::<serde_json::Value>("recentImages", RecentPayload { limit: limit.unwrap_or(18) }).map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    {
        let _ = (photos, limit);
        Err(UNSUPPORTED.to_string())
    }
}

/// `{ name, type, data }` for one of those pictures, scaled for the agent; `data` is base64.
#[tauri::command(async)]
pub fn read_image(photos: State<'_, Photos>, id: String) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return photos.handle.run_mobile_plugin::<serde_json::Value>("readImage", ImagePayload { id }).map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    {
        let _ = (photos, id);
        Err(UNSUPPORTED.to_string())
    }
}

/// `{ where: "gallery" | "downloads" }` once the picture (`data` is base64) is saved on the phone.
#[tauri::command(async)]
pub fn image_save(photos: State<'_, Photos>, name: String, mime: String, data: String) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return photos.handle.run_mobile_plugin::<serde_json::Value>("imageSave", FilePayload { name, mime, data }).map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    {
        let _ = (photos, name, mime, data);
        Err(UNSUPPORTED_FILES.to_string())
    }
}

/// `{}` once Android's share sheet has been opened for the picture (`data` is base64).
#[tauri::command(async)]
pub fn image_share(photos: State<'_, Photos>, name: String, mime: String, data: String) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    return photos.handle.run_mobile_plugin::<serde_json::Value>("imageShare", FilePayload { name, mime, data }).map_err(|e| e.to_string());
    #[cfg(not(target_os = "android"))]
    {
        let _ = (photos, name, mime, data);
        Err(UNSUPPORTED_FILES.to_string())
    }
}

pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::<Wry>::new("photos")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin("com.maxmoffa.flowcode.mobile", "PhotosPlugin")?;
                app.manage(Photos { handle });
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = api;
                app.manage(Photos {});
            }
            Ok(())
        })
        .build()
}
