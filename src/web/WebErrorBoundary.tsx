import { Component, type ErrorInfo, type ReactNode } from "react";

/** The browser build's last line: an error that unmounts React would otherwise leave an empty, transparent page
 * (inside Flow's frame that is just Flow's background). This draws an opaque card instead, with the error and a
 * reload. Inline styles only: the theme's variables may be what is broken. */
export class WebErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[web] the app stopped:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const it = typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("it");
    return (
      <div
        role="alert"
        style={{
          position: "fixed",
          inset: 0,
          display: "grid",
          placeItems: "center",
          padding: 24,
          background: "#161C17",
          color: "#E9EFE8",
          font: "14px/1.5 system-ui, sans-serif",
          zIndex: 2147483647,
        }}
      >
        <div style={{ maxWidth: 520, width: "100%", display: "grid", gap: 12 }}>
          <b style={{ fontSize: 17 }}>{it ? "Flowcode si è fermato" : "Flowcode stopped"}</b>
          <span style={{ opacity: 0.75 }}>{it ? "Un errore ha interrotto la pagina. Ricaricala per riprovare." : "An error stopped the page. Reload it to try again."}</span>
          <pre
            style={{
              margin: 0,
              padding: 12,
              borderRadius: 10,
              background: "rgba(255,255,255,0.06)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 200,
              overflow: "auto",
              font: "12px/1.45 ui-monospace, monospace",
            }}
          >
            {error.message || String(error)}
          </pre>
          <button
            type="button"
            onClick={() => location.reload()}
            style={{ justifySelf: "start", padding: "8px 16px", borderRadius: 10, border: 0, background: "#8FC9A0", color: "#0F1410", fontWeight: 600, cursor: "pointer" }}
          >
            {it ? "Ricarica" : "Reload"}
          </button>
        </div>
      </div>
    );
  }
}
