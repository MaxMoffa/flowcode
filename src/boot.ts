// Window-level setup shared by every frontend entry point (main.tsx for the
// app, installer-main.tsx for the installer binary). Imported for its side
// effects, before anything renders.

// WebKitGTK (Tauri's WebView on Linux) accepts the `backdrop-filter` CSS
// property but never actually renders it, on any GPU/compositing mode -
// unlike WKWebView (macOS) and WebView2 (Windows), which do. Without this,
// low-alpha "glass" panels are see-through with no blur, i.e. unreadable.
// So: real glass (low alpha + blur) where the engine supports it, an opaque
// fallback where it doesn't.
function detectPlatform(): "linux" | "macos" | "windows" | "other" {
  const ua = navigator.userAgent;
  if (ua.includes("Windows")) return "windows";
  if (ua.includes("Macintosh") || ua.includes("Mac OS")) return "macos";
  if (ua.includes("Linux")) return "linux";
  return "other";
}
document.documentElement.dataset.platform = detectPlatform();

// Native drag-drop is off (tauri.conf.json) so the chat composer gets HTML5
// file drops; a file dropped anywhere else would navigate the webview to it.
for (const type of ["dragover", "drop"]) {
  window.addEventListener(type, (e) => {
    if ((e as DragEvent).dataTransfer?.types.includes("Files")) e.preventDefault();
  });
}
