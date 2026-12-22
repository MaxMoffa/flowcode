import { Component, type ErrorInfo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";

/** Without it a render error unmounts the whole window and leaves it blank.
 * Self-contained on purpose: nothing here depends on the app that just failed. */
export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("render crash", error, info.componentStack);
    const message = `${error.name}: ${error.message}\n${error.stack ?? ""}\n${info.componentStack ?? ""}`;
    void invoke("ui_crash_record", { message }).catch((err: unknown) => console.warn("ui_crash_record failed", err));
  }

  /** The backend releases the window's terminals and chats first, so the new page does not open them twice. */
  reload = () => {
    void invoke("ui_reload").catch(() => window.location.reload());
  };

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" style={{ position: "fixed", inset: 0, display: "grid", placeItems: "center", padding: 24, background: "#16161a", color: "#ddd", font: "14px system-ui", textAlign: "center" }}>
        <div style={{ maxWidth: 420 }}>
          <h2>{t("crash.ui.title")}</h2>
          <p>{t("crash.ui.text")}</p>
          <button type="button" onClick={this.reload} style={{ padding: "8px 20px", borderRadius: 8, border: "1px solid #555", background: "#2a2a31", color: "inherit", font: "inherit", cursor: "pointer" }}>
            {t("crash.ui.reload")}
          </button>
        </div>
      </div>
    );
  }
}
