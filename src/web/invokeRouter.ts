// What `invoke(cmd, args)` does in the browser build (see shim/core.ts): the
// `remote_host_*` commands run over the page's WebSocket to the container; every
// other command is a local-backend one, so it either has a safe default here
// (what "nothing there" looks like) or is refused with "unavailable in web".
import type { ServerMsg } from "../../shared/remote-types";
import type { HostLink } from "./hostLink";
import { servicePath } from "./baseUrl";
import { WEB_HOST_ID } from "./isWeb";

const unavailable = (cmd: string) => new Error(`${cmd}: unavailable in web`);

/** Local commands with a harmless answer. Factories, so no caller can mutate a shared default. */
const DEFAULTS: Record<string, () => unknown> = {
  // Lists of local things: none.
  list_plugins: () => [],
  view_plugins_list: () => [],
  profiles_list: () => ({ profiles: [], project_defaults: {}, default_logged_in: null, default_accounts: null }),
  list_shell_options: () => [],
  list_agent_sessions: () => [],
  list_claude_sessions: () => [],
  missing_dirs: () => [],
  terminal_delegates: () => [],
  git_worktrees: () => [],
  git_branches: () => [],
  dictation_models: () => [],
  dictation_gpus: () => [],
  browser_downloads_list: () => [],
  // None: the fields keep the browser's own spell checking.
  spell_languages: () => [],
  powershell_history: () => [],
  history_titles: () => ({}),
  agent_versions: () => null,
  agent_tools: () => [],
  home_dir: () => "/",
  save_plugin: () => null,
  config_dir: () => "/",
  take_installer_features: () => null,
  set_window_square_corners: () => null,
  get_hardware_acceleration: () => false,
  // Local capabilities: none.
  dictation_supported: () => false,
  network_online: () => true,
  codex_needs_no_daemon: () => false,
  crash_pending: () => [],
  attention_set: () => null,
  // Reporting to / pinging the local backend: nothing to tell.
  diag_ping: () => null,
  window_report_tabs: () => null,
  notify_once: () => null,
  notify_show: () => null,
  notify_phones: () => null,
  set_ui_language: () => null,
  newtab_background_get: () => null,
  read_shortcuts_overrides: () => null,
  read_shortcuts_defaults: () => null,
  window_take_init: () => null,
  session_put: () => null,
  chat_hibernation_get: () => null,
  chat_goal: () => null,
  remote_publish_usage: () => null,
  remote_publish_update: () => null,
  remote_publish_settings: () => null,
  remote_publish_profiles: () => null,
  remote_publish_browser_tabs: () => null,
  remote_publish_actions: () => null,
  remote_set_enabled: () => null,
  remote_status: () => null,
  agent_messages_config: () => null,
  dictation_set_remote_prefs: () => null,
};

/** Files picked in the composer, kept in memory until `remote_host_upload` posts them. */
const staged = new Map<string, { bytes: Uint8Array }>();
let stagedSeq = 0;

async function upload(args: { chatId: string; upload: string; name: string; mime: string }): Promise<string> {
  const file = staged.get(args.upload);
  if (!file) throw new Error("attachment gone");
  const url = servicePath(`upload?chat=${encodeURIComponent(args.chatId)}&name=${encodeURIComponent(args.name)}&mime=${encodeURIComponent(args.mime)}`);
  const res = await fetch(url, { method: "POST", body: file.bytes as BodyInit, headers: { "content-type": "application/octet-stream" } });
  let body: { id?: string; error?: string } | null = null;
  try {
    body = (await res.json()) as { id?: string; error?: string };
  } catch {
    // not JSON: reported below
  }
  if (!res.ok || !body || body.error || !body.id) throw new Error(body?.error ?? `upload failed (${res.status})`);
  return body.id;
}

/** The changelog straight from GitHub (its API answers browsers), shaped like updater.rs release_notes. */
async function releaseNotes(): Promise<unknown> {
  const res = await fetch("https://api.github.com/repos/MaxMoffa/flowcode/releases?per_page=100", { headers: { accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  const list = (await res.json()) as { tag_name: string; name?: string | null; body?: string | null; published_at?: string | null; html_url: string; prerelease: boolean; draft: boolean }[];
  return list
    .filter((r) => !r.draft)
    .map((r) => ({
      version: r.tag_name.replace(/^v/, ""),
      title: r.name?.trim() ? r.name : r.tag_name,
      notes: r.body ?? "",
      published_at: r.published_at ?? "",
      page_url: r.html_url,
      prerelease: r.prerelease,
    }));
}

const COVERS_URL = "https://maxmoffa.github.io/flowcode/assets/releases";
/** A release's cover as an address the page loads itself (the site's generic one when it has none), like release_cover. */
async function releaseCover(version: unknown): Promise<string | null> {
  if (typeof version !== "string" || !/^[A-Za-z0-9.-]+$/.test(version)) return null;
  for (const name of [`v${version}`, "generic"]) {
    try {
      const res = await fetch(`${COVERS_URL}/${name}.png`, { method: "HEAD" });
      if (res.ok) return `${COVERS_URL}/${name}.png`;
    } catch {
      return null;
    }
  }
  return null;
}

const warned = new Set<string>();

export async function routeInvoke(link: HostLink, cmd: string, args?: unknown, _options?: unknown): Promise<unknown> {
  const a = (args ?? {}) as Record<string, unknown>;
  switch (cmd) {
    case "remote_hosts":
      link.start();
      return [link.hostInfo()];
    case "remote_host_connect":
      link.start();
      return null;
    case "remote_host_disconnect":
      // The container is the only host and the page its only client: nothing to hang up.
      return null;
    case "remote_host_send":
      if (a.id !== WEB_HOST_ID) throw new Error("not connected");
      await link.send(a.msg as Parameters<HostLink["send"]>[0]);
      return null;
    case "remote_host_cached":
      return a.id === WEB_HOST_ID ? link.cached() : ([] as ServerMsg[]);
    case "remote_host_upload":
      return upload(a as { chatId: string; upload: string; name: string; mime: string });
    case "remote_host_fingerprint":
      return "web";
    case "chat_stage_attachment": {
      const id = `web-${++stagedSeq}`;
      staged.set(id, { bytes: args as Uint8Array });
      return id;
    }
    case "release_notes":
      return releaseNotes();
    case "release_cover":
      return releaseCover(a.version);
    case "chat_unstage_attachment":
      staged.delete(String(a.upload));
      return null;
  }
  const make = DEFAULTS[cmd];
  if (make) return make();
  if (!warned.has(cmd)) {
    warned.add(cmd);
    console.debug(`[web] invoke("${cmd}") is unavailable in the browser build`);
  }
  throw unavailable(cmd);
}
