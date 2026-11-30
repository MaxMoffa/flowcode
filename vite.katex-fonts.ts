import type { Plugin } from "vite";

/**
 * KaTeX's stylesheet lists every font three times (woff2, woff, ttf), so Vite
 * emits all 60 files into the bundle. Every webview Flowcode runs in
 * (WebView2, WKWebView, WebKitGTK, Android System WebView) picks the woff2,
 * so the woff/ttf copies (~800 KB, already compressed - they stay that big
 * inside the binary) are never loaded. Shared by the desktop and mobile
 * Vite configs.
 */
export function katexWoff2Only(): Plugin {
  return {
    name: "flowcode:katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex(\.min)?\.css$/.test(id.split("?")[0])) return null;
      return code.replace(/,\s*url\([^)]+\.woff\)\s*format\("woff"\)/g, "").replace(/,\s*url\([^)]+\.ttf\)\s*format\("truetype"\)/g, "");
    },
  };
}
