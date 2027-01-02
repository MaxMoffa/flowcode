// DEV ONLY: lets the UI render in a plain browser (open /?mock). Imported from
// main.tsx behind `import.meta.env.DEV`, so it never reaches a production build.
import { emit } from "@tauri-apps/api/event";
import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { chatMock, chatMockCaps, chatMockConnect, mockViews } from "./devMockChat";
import { termMock } from "./devMockTerm";
import { explorerMock } from "./devMockExplorer";
import { gitMock } from "./devMockGit";
import { providerAuthMock } from "./devMockProviderAuth";
import type { BrowserTabsSnapshot, ClientMsg, Tab } from "../../shared/remote-types";
import type { Route } from "../../shared/route";

const tabs: Tab[] = [
  { ptyId: "p1", tabId: "t1", window: "w1", label: "flowcode", cwd: "C:/Users/massi/Progetti/flowcode", cols: 80, rows: 24, cli: "claude", status: "waiting", context: { used: 16000, window: 200000 } },
  { ptyId: "p2", tabId: "t2", window: "w1", label: "api-server", cwd: "C:/Users/massi/api", cols: 80, rows: 24, cli: "codex", status: "busy", context: { used: 48000, window: 200000 } },
  { ptyId: "p3", tabId: "t3", window: "w1", label: "docs", cwd: "C:/Users/massi/Progetti/docs", cols: 80, rows: 24 },
  { ptyId: "p5", tabId: "t5", window: "w1", label: "opencode-lab", cwd: "C:/Users/massi/Progetti/lab", cols: 80, rows: 24, cli: "opencode", status: "idle", context: { used: 31000, window: 128000 } },
  { ptyId: "p6", tabId: "t6", window: "w1", label: "cline-lab", cwd: "C:/Users/massi/Progetti/lab", cols: 80, rows: 24, cli: "cline", status: "idle", context: { used: 42000, window: 200000 } },
  { ptyId: "p4", tabId: "t4", window: "w2", label: "PowerShell", cwd: "C:/Users/massi", cols: 80, rows: 24 },
];

const mockActions = [{ id: "commit", label: "Commit" }, { id: "usage", label: "Utilizzo Claude", icon: "M4 18a8 8 0 1 1 16 0M12 18l4-7" },
  { id: "pull", label: "Pull" },
  { id: "claude-code", label: "Claude Code", cli: "claude" },
  { id: "codex-cli", label: "Codex CLI", cli: "codex" },
  { id: "opencode", label: "OpenCode", cli: "opencode" },
  { id: "cline", label: "Cline", cli: "cline" },
];

/** A reset about two hours ahead, worded the way Claude Code words it ("3pm"). */
const soon = (() => {
  const h = new Date(Date.now() + 2 * 3_600_000).getHours();
  return `${h % 12 || 12}${h < 12 ? "am" : "pm"}`;
})();
/** A dated reset three days ahead ("Sep 19, 12am"). */
const later = (() => {
  const d = new Date(Date.now() + 3 * 86_400_000);
  return `${d.toLocaleString("en-US", { month: "short" })} ${d.getDate()}, 12am`;
})();
const gauges = (a: number, b: number) => [
  { kind: "session", label: "Sessione 5 ore", percent: a, resets: soon },
  { kind: "week", label: "Settimana", percent: b, resets: later },
];

const L = { profile: "lavoro-1fa968", profileName: "Lavoro", profileColor: "#6f9bcf" };
const usage = [
  {
    pluginId: "mistral-vibe",
    label: "Mistral Vibe",
    metrics: [
      { kind: "spend", label: "Oggi", period: "today", cost: 1.84, tokens: 410_000, sessions: 3 },
      { kind: "spend", label: "7 giorni", period: "week", cost: 9.2, tokens: 2_100_000, sessions: 14 },
      { kind: "spend", label: "30 giorni", period: "month", cost: 31.6, tokens: 7_400_000, sessions: 52 },
    ],
  },
  { pluginId: "gemini-cli", label: "Gemini CLI", metrics: [{ kind: "loggedOut", label: "Non collegato", command: "gemini" }] },
  {
    pluginId: "cline",
    label: "Cline",
    metrics: [
      { kind: "other", label: "Collegato" },
      { kind: "spend", label: "Oggi", period: "today", cost: 0.12, tokens: 95_000, sessions: 1 },
      { kind: "spend", label: "7 giorni", period: "week", cost: 1.4, tokens: 540_000, sessions: 6 },
      { kind: "spend", label: "30 giorni", period: "month", cost: 5.2, tokens: 2_100_000, sessions: 19 },
    ],
  },
  {
    pluginId: "opencode",
    label: "OpenCode",
    metrics: [
      { kind: "other", label: "Collegato" },
      { kind: "spend", label: "Oggi", period: "today", cost: 0.73, tokens: 180_000, sessions: 2 },
      { kind: "spend", label: "7 giorni", period: "week", cost: 4.1, tokens: 960_000, sessions: 9 },
      { kind: "spend", label: "30 giorni", period: "month", cost: 12.5, tokens: 3_200_000, sessions: 31 },
    ],
  },
  { pluginId: "codex-cli", label: "Codex", metrics: gauges(0.09, 0.78) },
  { pluginId: "claude-code", label: "Claude Code", metrics: gauges(0.42, 0.18) },
  { pluginId: "codex-cli", label: "Codex", ...L, metrics: gauges(1, 0.95) },
  { pluginId: "claude-code", label: "Claude Code", ...L, metrics: gauges(0.63, 0.31) },
];

const mockProfiles = [
  {
    id: "lavoro-1fa968",
    name: "Lavoro",
    color: "#6f9bcf",
    loggedIn: { claude: true, codex: true, vibe: false, gemini: false, opencode: false, cline: false },
    accounts: { claude: { kind: "account", label: "max.rossi@example.com", detail: "Personale" }, codex: { kind: "apiKey", label: "…x9Qz", detail: null } },
  },
  { id: "personale-22b1c0", name: "Personale", color: "#22c55e", loggedIn: { claude: true, codex: false, vibe: false, gemini: false, opencode: false, cline: false }, accounts: { claude: { kind: "account", label: "luca.bianchi@example.com", detail: null } } },
];

// The default profile's sign-ins, with the identities behind them.
const mockDefaultLoggedIn = {
  claude: true,
  codex: false,
  vibe: false,
  gemini: false,
  opencode: false,
  cline: false,
  accounts: { claude: { kind: "account", label: "mario.verdi@example.com", detail: "Team" } },
};

const mockSettings = {
  theme: "dark",
  resolvedTheme: "dark",
  palette: "terracotta",
  terminalPalette: null,
  contrast: 0.5,
  glassOpacity: 0.6,
  language: "system",
  resolvedLanguage: "it",
  languages: [
    { id: "it", name: "Italiano" },
    { id: "en", name: "English" },
  ],
  colors: {},
  terminalColors: {},
  palettes: [
    { id: "terracotta", name: "Terracotta", bg: "#1a1511", accent: "#9db984", accent2: "#c9975a" },
    { id: "ocean", name: "Oceano", bg: "#0e1620", accent: "#6f9bcf", accent2: "#5ec2c2" },
  ],
  terminalFontSize: 13,
  bannerEnabled: true,
  confirmLinkOpen: true,
  linkPreviews: "never",
  chatMcpIcons: true,
  restoreSession: true,
  newTabPage: false,
  notify: { done: true, input: true, exited: false, limitReset: true },
  autoResume: { enabled: true, message: "continua" },
};

// The desktop browser's tabs: a dev server, a file, an external page. `browserop` changes them like the desktop would.
const mockBrowser: BrowserTabsSnapshot = {
  pages: [
    { id: "bp1", kind: "url", url: "http://localhost:5173/", canBack: false, canForward: false },
    { id: "bp2", kind: "file", path: "C:/Users/massi/Documents/site/index.html" },
    { id: "bp3", kind: "url", url: "https://developer.mozilla.org/en-US/docs/Web", canBack: false, canForward: false },
  ],
  activeId: "bp1",
  servers: [{ url: "http://localhost:3000", port: 3000, alive: true }],
  opened: null,
};
const emitBrowserTabs = () => emit("remote://msgs", [{ t: "browsertabs", tabs: structuredClone(mockBrowser) }]);

function mockBrowserOp(msg: ClientMsg | undefined) {
  if (msg?.t !== "browserop") return;
  const op = msg.op;
  if (op.op === "openUrl" || op.op === "openFile") {
    const id = `bp${Date.now()}`;
    mockBrowser.pages.push(op.op === "openUrl" ? { id, kind: "url", url: op.url, canBack: false, canForward: false } : { id, kind: "file", path: `C:/Users/massi/${op.path}` });
    mockBrowser.opened = { nonce: op.nonce, pageId: id };
  } else if (op.op === "close") {
    mockBrowser.pages = mockBrowser.pages.filter((p) => p.id !== op.id);
    if (mockBrowser.activeId === op.id) mockBrowser.activeId = mockBrowser.pages[0]?.id ?? null;
  } else if (op.op === "navigate") {
    const p = mockBrowser.pages.find((x) => x.id === op.id);
    if (p?.kind === "url") p.url = op.url;
  }
  setTimeout(() => void emitBrowserTabs(), 150);
}

/** Closing or renaming a terminal tab: the list the desktop would push next. */
function mockTabs(msg: ClientMsg | undefined) {
  if (msg?.t === "newtab") {
    const id = `new-${Date.now()}`;
    tabs.push({ ptyId: id, tabId: id, window: "w1", label: msg.cli ?? "Terminale", cwd: msg.cwd ?? "C:/Users/massi", cols: 80, rows: 24, ...(msg.cli ? { cli: msg.cli, status: "idle" as const } : {}) });
    setTimeout(() => void emit("remote://msgs", [{ t: "tabs", tabs: [...tabs] }]), 80);
    return;
  }
  if (msg?.t === "tabop" && "ptyId" in msg.target) {
    const { ptyId } = msg.target;
    const at = tabs.findIndex((x) => x.ptyId === ptyId);
    if (at < 0) return;
    const op = msg.op;
    if (op.kind === "duplicate") {
      const id = `dup-${Date.now()}`;
      tabs.splice(at + 1, 0, { ...tabs[at], ptyId: id, tabId: id });
    } else if (op.kind === "notify") {
      if (op.on) delete tabs[at].notify;
      else tabs[at].notify = false;
    } else if (op.kind === "groupCollapse") {
      const gid = tabs[at].group?.id;
      for (const x of tabs) if (gid && x.group?.id === gid) x.group = { ...x.group, collapsed: op.collapsed };
    } else if (op.kind === "move") {
      // The index counts within the tab's window strip (the mock has no chats in it).
      const win = tabs.filter((x) => x.window === tabs[at].window);
      const [moved] = tabs.splice(at, 1);
      const rest = win.filter((x) => x !== moved);
      const to = Math.min(op.index, rest.length);
      const before = rest[to];
      tabs.splice(before ? tabs.indexOf(before) : tabs.indexOf(rest[rest.length - 1]) + 1, 0, moved);
    }
    setTimeout(() => void emit("remote://msgs", [{ t: "tabs", tabs: [...tabs] }]), 60);
    return;
  }
  if (msg?.t !== "rename" && msg?.t !== "closetab") return;
  const at = tabs.findIndex((x) => x.ptyId === msg?.ptyId);
  if (at < 0) return;
  if (msg?.t === "closetab") tabs.splice(at, 1);
  else if (msg?.t === "rename" && msg.label) tabs[at].label = msg.label;
  else return;
  void emit("remote://msgs", [{ t: "tabs", tabs: [...tabs] }]);
}

// What the desktop sends once the link is up: its features, the chats and the view plugins.
async function chatHello() {
  await emit("remote://msgs", [{ t: "ready", deviceName: "Telefono", hostName: "Il mio PC", appVersion: "0.14.0", proto: 2, caps: ["fileExplorer", "rename", "profiles", "profileLogin", "providerAuth", "profileAgents", "newTabProfile", "background", "gemini", "opencode", "cline", "closeTab", "tabOps", "git", "history", "resume", "browserTabs", ...chatMockCaps] }]);
  await chatMockConnect();
  await emitBrowserTabs();
  await emit("remote://msgs", [{ t: "views", views: mockViews }]);
}

// Plugin views load from the app's custom scheme; give the browser the URL shape the webview has.
mockConvertFileSrc("windows");

// ?mock=pairing starts unpaired (pairing never answers); ?mock=pairing-ok answers after 3 s.
const unpaired = location.search.includes("mock=pairing");
const answers = location.search.includes("pairing-ok");
// ?mock&down: the link never comes up (ghost loader, then the link screen), to check them in a browser.
const linkDown = location.search.includes("down");

// The path the mock link is on: ?route=lan|offline|tailscale|own|backup, a public relay by default.
const relayed = { kind: "relay", addr: "use1-1.relay.n0.iroh.link", rttMs: 142, offline: false } as const;
const lan: Route = { kind: "direct", net: "lan", addr: "192.168.1.20", rttMs: 3, offline: false };
const routes: Record<string, Route> = {
  public: { ...relayed, relay: "public" },
  lan,
  offline: { ...lan, offline: true },
  tailscale: { kind: "direct", net: "tailscale", addr: "100.101.12.8", rttMs: 21, offline: false },
  own: { ...relayed, relay: "own", addr: "relay.esempio.it", rttMs: 34 },
  backup: { ...relayed, relay: "backup" },
};
const routeName = new URLSearchParams(location.search).get("route") ?? "public";
const mockRoute = routes[routeName] ?? routes.public;

/** A gradient JPEG as base64 (no prefix), standing in for a phone photo. */
function mockPhoto(size: number, seed: number): string {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, size, size);
  grad.addColorStop(0, `hsl(${(seed * 47) % 360} 55% 55%)`);
  grad.addColorStop(1, `hsl(${(seed * 47 + 80) % 360} 60% 30%)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return c.toDataURL("image/jpeg", 0.7).split(",")[1];
}

mockIPC(
  (cmd, args) => {
    switch (cmd) {
      case "pairing_state":
        return unpaired ? { paired: false } : { paired: true, hostName: "Il mio PC" };
      case "inspect_ticket":
        return { hostName: "Il mio PC", fingerprint: "K3M9QD" };
      case "upload_chat_file":
        return new Promise((resolve) => setTimeout(() => resolve(crypto.randomUUID()), 400));
      case "my_fingerprint":
        return "A7K9QX";
      case "pair":
        return new Promise((resolve) => {
          if (!answers) return;
          setTimeout(() => {
            resolve(null);
            void emit("remote://state", { status: "online", hostName: "Il mio PC" });
            void emit("remote://route", mockRoute);
            void chatHello();
            void emit("remote://msgs", [{ t: "tabs", tabs }]);
            void emit("remote://msgs", [{ t: "usage", items: usage }]);
            void emit("remote://msgs", [{ t: "settings", settings: mockSettings }]);
            void emit("remote://msgs", [{ t: "profiles", profiles: mockProfiles, defaultLoggedIn: mockDefaultLoggedIn }]);
            void emit("remote://msgs", [{ t: "actions", actions: mockActions }]);
          }, 3000);
        });
      case "plugin:barcode-scanner|check_permissions":
      case "plugin:barcode-scanner|request_permissions":
        return { camera: "granted" };
      case "plugin:barcode-scanner|scan":
        return new Promise(() => {});
      case "connect":
        if (linkDown) {
          setTimeout(() => void emit("remote://state", { status: "offline", hostName: "Il mio PC", phase: "waiting", attempt: 2, retryAt: Date.now() + 9000, error: "dial timed out (mock)" }), 50);
          return null;
        }
        setTimeout(async () => {
          await emit("remote://state", { status: "online", hostName: "Il mio PC" });
          await emit("remote://route", mockRoute);
          await chatHello();
          await emit("remote://msgs", [{ t: "tabs", tabs }]);
          await emit("remote://msgs", [{ t: "usage", items: usage }]);
          await emit("remote://msgs", [{ t: "settings", settings: mockSettings }]);
          await emit("remote://msgs", [{ t: "profiles", profiles: mockProfiles, defaultLoggedIn: mockDefaultLoggedIn }]);
          await emit("remote://msgs", [{ t: "actions", actions: mockActions }]);
        }, 50);
        return null;
      case "remote_route":
        return linkDown || unpaired ? null : mockRoute;
      case "remote_own_relay":
        return routeName === "own" || routeName === "backup" ? "relay.esempio.it" : null;
      case "computers":
        return [{ id: "dev", hostName: "Il mio PC", active: true }];
      case "switch_computer":
      case "forget_computer":
        return undefined;
      case "platform":
        return "mobile";
      case "speech_available":
        return false;
      // No native browser view in a plain browser: iframe and placeholder.
      case "nb_available":
        return false;
      // The "+" drawer's recent photos (Kotlin PhotosPlugin on a phone). ?photos=denied shows the permission card, ?photos=none the empty state.
      case "photos_permission":
        return { granted: true };
      case "recent_images": {
        const mode = new URLSearchParams(location.search).get("photos");
        if (mode === "denied") return { granted: false, items: [] };
        if (mode === "none") return { granted: true, items: [] };
        return new Promise((resolve) => setTimeout(() => resolve({ granted: true, items: Array.from({ length: 8 }, (_, i) => ({ id: String(i + 1), thumb: mockPhoto(112, i) })) }), 600));
      }
      case "read_image":
        return { name: `photo-${(args as { id: string }).id}.jpg`, type: "image/jpeg", data: mockPhoto(640, Number((args as { id: string }).id)) };
      case "image_save":
        return { where: "gallery" };
      case "image_share":
        return {};
      case "dict_audio_start":
        throw "not available in the browser mock";
      case "dict_audio_stop":
      case "dict_audio_cancel":
        return undefined;
      case "background_settings":
        return { enabled: false, capMinutes: 120 };
      case "request_notification_permission":
      case "notification_permission":
        return true;
      case "release_notes":
        return [
          { version: "0.33.0", title: "Tablet polish", notes: "## Features\n- Quick actions show your usage.\n- A **What's new** page.\n\n## Bug fixes\n- Tabs reorder smoothly.", published_at: "2026-11-12T09:00:00Z", page_url: "https://github.com/MaxMoffa/flowcode/releases/tag/v0.33.0", prerelease: false },
          { version: "0.32.0", title: "Remote hosts", notes: "## Improvements\n- Faster reconnect.\n- Goal chip in the composer.", published_at: "2026-11-11T09:00:00Z", page_url: "https://github.com/MaxMoffa/flowcode/releases/tag/v0.32.0", prerelease: false },
          { version: "0.31.0-beta.1", title: "OpenCode (beta)", notes: "", published_at: "2026-11-08T09:00:00Z", page_url: "https://github.com/MaxMoffa/flowcode/releases/tag/v0.31.0-beta.1", prerelease: true },
        ];
      case "view_cache_has":
        return true;
      case "view_cache_write":
      case "view_cache_commit":
      case "view_cache_prune":
        return undefined;
      default:
        if (cmd === "send") {
          mockTabs((args as { msg?: ClientMsg }).msg);
          mockBrowserOp((args as { msg?: ClientMsg }).msg);
        }
        if (cmd === "send") explorerMock((args as { msg?: ClientMsg }).msg);
        if (cmd === "send") gitMock((args as { msg?: ClientMsg }).msg);
        if (cmd === "send") providerAuthMock((args as { msg?: ClientMsg }).msg);
        if (cmd === "send") chatMock((args as { msg?: Parameters<typeof chatMock>[0] }).msg);
        return termMock(cmd, args);
    }
  },
  { shouldMockEvents: true },
);
