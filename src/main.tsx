import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import "./boot";
import "./themes/themes.css";
import { I18nProvider } from "./i18n";
import { startDiagPing } from "./diagPing";
import { isWeb } from "./web/isWeb";

// A separate root, not a route inside <App/>: the installer boots before
// Flowcode itself is set up, so it must never mount the main shell's own
// state (terminal tabs, settings, plugins...) even transiently. Also opened
// this way under `npm run dev` to work on the wizard; the real
// `flowcode-installer` binary ships its own slimmer build of it
// (installer-main.tsx, see src-tauri/installer/tauri.conf.json).
const isInstaller = window.location.hash === "#installer";
// The window context menus are drawn in (see context-menu/menuPopupClient.ts).
const isMenuPopup = window.location.hash === "#menu-popup";
// Each entry point is its own chunk, so neither binary loads the other's code.
const Root = isInstaller
  ? lazy(() => import("./installer/InstallerFlow").then((m) => ({ default: m.InstallerFlow })))
  : isMenuPopup
    ? lazy(() => import("./context-menu/MenuPopupRoot").then((m) => ({ default: m.MenuPopupRoot })))
    : lazy(() => import("./App"));

// The app windows only: the installer has no such command, the menu popup is not a window to watch.
if (!isInstaller && !isMenuPopup && !isWeb) startDiagPing();
function render() {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <I18nProvider>
        <Suspense fallback={null}>
          <Root />
        </Suspense>
      </I18nProvider>
    </React.StrictMode>,
  );
}

// The browser build lives inside the container serving it: adopt it as the active host before anything renders (and,
// inside Flow's frame, before Flow's theme and kept UI state are in: see web/boot.ts). Tauri renders at once.
if (isWeb) void import("./web/boot").then((m) => m.bootWeb()).finally(render);
else render();
