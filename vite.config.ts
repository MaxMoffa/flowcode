import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { katexWoff2Only } from "./vite.katex-fonts";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

/** The Tauri modules the web build replaces, and the src/web/shim file standing in for each. */
const WEB_SHIMS: Record<string, string> = {
  "@tauri-apps/api/core": "core",
  "@tauri-apps/api/event": "event",
  "@tauri-apps/api/window": "window",
  "@tauri-apps/api/webviewWindow": "webviewWindow",
  "@tauri-apps/api/app": "app",
  "@tauri-apps/plugin-opener": "opener",
};

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [react(), katexWoff2Only()],

  // `vite build --mode installer` (part of `npm run build`): the installer
  // binary's own frontend - only installer.html and what it imports, into
  // dist-installer/ (src-tauri/installer/tauri.conf.json embeds that folder,
  // not dist/, so the installer doesn't carry the whole app's bundle).
  ...(mode === "installer" && {
    build: {
      outDir: "dist-installer",
      emptyOutDir: true,
      rolldownOptions: { input: fileURLToPath(new URL("./installer.html", import.meta.url)) },
    },
  }),

  // `vite build --mode web` (npm run build:web): the desktop frontend for a plain
  // browser, served by the Docker headless host. Every @tauri-apps module is
  // swapped for src/web/shim (see docs/design/docker-web-ui-plan.md).
  // `base: "./"`: every asset address is relative to the page, so the build also works under the ticketed prefix
  // of Flow's frame proxy (`/space/<id>/~<ticket>/`, space contract 6.1), not only at the root of the container.
  ...(mode === "web" && {
    base: "./",
    build: {
      outDir: "dist-web",
      emptyOutDir: true,
      rolldownOptions: { input: fileURLToPath(new URL("./index.html", import.meta.url)) },
    },
  }),

  resolve: {
    alias: [
      ...(mode === "web"
        ? Object.entries(WEB_SHIMS).map(([find, file]) => ({ find, replacement: fileURLToPath(new URL(`./src/web/shim/${file}.ts`, import.meta.url)) }))
        : []),
      // @flowkit-io/react's style.css unconditionally @imports this for its
      // "location" step type, which Flowcode's welcome flow doesn't use -
      // maplibre-gl itself is an optional peer dependency we don't install,
      // so without this alias the CSS import 404s. See src/welcome/empty.css.
      {
        find: "maplibre-gl/dist/maplibre-gl.css",
        replacement: fileURLToPath(new URL("./src/welcome/empty.css", import.meta.url)),
      },
    ],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`, and `design` - a stray
      // .html there otherwise triggers a full page reload, killing every
      // open terminal session
      ignored: ["**/src-tauri/**", "**/design/**"],
    },
  },
}));
