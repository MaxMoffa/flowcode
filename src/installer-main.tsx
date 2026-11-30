import React from "react";
import ReactDOM from "react-dom/client";
import "./boot";
import "./themes/themes.css";
import { I18nProvider } from "./i18n";
import { InstallerFlow } from "./installer/InstallerFlow";

// Entry point of the installer binary's own frontend (installer.html, built
// into dist-installer/ by `vite build --mode installer`). Kept apart from
// main.tsx so flowcode-installer embeds only the wizard, not the whole app
// (editor, mermaid, pdf.js...). main.tsx's `#installer` route still renders
// the same wizard for working on it under `npm run dev`.
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <I18nProvider>
      <InstallerFlow />
    </I18nProvider>
  </React.StrictMode>,
);
