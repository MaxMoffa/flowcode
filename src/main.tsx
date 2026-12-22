import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import "./boot";
import "./themes/themes.css";
import { I18nProvider } from "./i18n";
import { startDiagPing } from "./diagPing";
import { isWeb } from "./web/isWeb";
import { WebErrorBoundary } from "./web/WebErrorBoundary";
import { AppErrorBoundary } from "./crash/AppErrorBoundary";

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
// The browser build opens through the account gate (src/web/auth), which boots the app once the user is known.
const Root = isWeb
  ? lazy(() => import("./web/auth/AuthGate").then((m) => ({ default: m.AuthGate })))
  : isInstaller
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
        {isWeb ? (
          <WebErrorBoundary>
            <Suspense fallback={null}>
              <Root />
            </Suspense>
          </WebErrorBoundary>
        ) : isInstaller || isMenuPopup ? (
          <Suspense fallback={null}>
            <Root />
          </Suspense>
        ) : (
          <AppErrorBoundary>
            <Suspense fallback={null}>
              <Root />
            </Suspense>
          </AppErrorBoundary>
        )}
      </I18nProvider>
    </React.StrictMode>,
  );
}

// The browser build lives inside the container serving it: inside Flow's frame the page first hears from Flow (theme and
// kept UI state, see web/boot.ts); the container becomes the active host once the gate has a user. Tauri renders at once.
if (isWeb) void import("./web/boot").then((m) => m.bootWeb()).finally(render);
else render();
