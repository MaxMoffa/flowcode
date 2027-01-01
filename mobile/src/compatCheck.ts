// What the connected desktop supports. The desktop says so in `ready`
// (`appVersion`, `proto`, `caps`); one that says nothing predates the check and
// counts as protocol 1 with none of the optional features.
import type { RemoteCap } from "../../shared/remote-types";

/** The oldest desktop protocol this phone still works with; below it the app is blocked. */
const MIN_DESKTOP_PROTO = 1;

/** What desktops that send no `caps` (0.9 / 0.10) already had: profile create/update/delete/login for non-default profiles, and the background mode. */
export const LEGACY_CAPS: string[] = ["profiles", "profileLogin", "background"];

/** Every optional feature the phone knows, and the i18n key naming it for the user. */
export const CAP_LABELS = {
  fileExplorer: "files",
  rename: "capRename",
  closeTab: "capCloseTab",
  profiles: "capProfiles",
  profileLogin: "capProfileAgents",
  providerAuth: "providerAuthCapability",
  profileAgents: "capProfileAgents",
  profileAccounts: "capProfileAgents",
  newTabProfile: "capNewTabProfile",
  background: "capBackground",
  gemini: "capGemini",
  opencode: "capOpencode",
  cline: "capCline",
  chat: "capChat",
  agentViews: "capAgentViews",
  linkPreview: "capLinkPreview",
  terminalChat: "capTerminalChat",
  chatRename: "capChatRename",
  chatCloseTab: "capChatCloseTab",
  chatModel: "capChatModel",
  chatThought: "capChatThought",
  chatDefaults: "capChatModel",
  chatGoal: "capChatGoal",
  chatResume: "capChatResume",
  chatClear: "capChatClear",
  chatHandoff: "capChatHandoff",
  chatInTab: "capHistory",
  desktopUpdate: "capDesktopUpdate",
  preview: "capPreview",
  chatPreview: "capPreview",
  agentInsight: "capAgentInsight",
  git: "capGit",
  tabOps: "capTabOps",
  tabDeco: "capTabOps",
  history: "capHistory",
  stats: "capHistory",
  resume: "capHistory",
  chatAttach: "capHistory",
  chatConnectors: "capChat",
  browserTabs: "capBrowserTabs",
  chatPaging: "capChat",
  agentMessages: "capAgentMessages",
  browserConsent: "capBrowserTabs",
  // PC-to-PC only: the phone never uses them.
  historyDelete: "capHistory",
  newTabShell: "capTabOps",
  hostInfo: "capTabOps",
  fsSearch: "files",
  fsExtra: "files",
  // Only desktop clients follow the host size; a phone always sizes the pty itself.
  resized: "capChat",
  typedAgent: "capTerminalChat",
  // PC-to-PC or host-side only: the phone never needs them (a host with accounts just asks it to sign in).
  projectMove: "capTabOps",
  projectMoveHistory: "capTabOps",
  users: "capTabOps",
  // Docker host agent installs: managed from the web UI, never from the phone.
  agentAdmin: "capTabOps",
  // The web and desktop launchers ask for it; the phone does not yet.
  tabOpen: "capTabOps",
} as const satisfies Record<RemoteCap, string>;

/** Features the UI simply hides when the desktop lacks them: not worth a compatibility notice. */
const QUIET_CAPS: RemoteCap[] = ["agentAdmin", "tabOpen", "projectMove", "projectMoveHistory", "users", "historyDelete", "newTabShell", "hostInfo", "fsSearch", "fsExtra", "resized", "agentMessages", "browserConsent", "fileExplorer", "chat", "agentViews", "linkPreview", "terminalChat", "typedAgent", "chatRename", "chatCloseTab", "chatModel", "chatThought", "chatDefaults", "chatGoal", "chatResume", "chatClear", "chatHandoff", "chatInTab", "desktopUpdate", "preview", "chatPreview", "agentInsight", "providerAuth", "profileAccounts", "opencode", "cline", "git", "tabOps", "tabDeco", "history", "stats", "resume", "chatAttach", "chatConnectors", "browserTabs", "chatPaging"];

export interface HostInfo {
  appVersion?: string;
  proto: number;
  caps: string[];
  /** The desktop sent no version information at all. */
  legacy: boolean;
}

type CompatLevel = "ok" | "partial" | "blocked";

interface Compat {
  level: CompatLevel;
  /** Known features this desktop lacks (the quiet ones aside), in `CAP_LABELS` order. */
  missing: RemoteCap[];
}

/** Reads the version fields of a `ready` message; absent ones mean an old desktop. */
export function hostInfoFrom(m: { appVersion?: string; proto?: number; caps?: string[] }): HostInfo {
  const legacy = m.proto === undefined && m.appVersion === undefined && m.caps === undefined;
  return { appVersion: m.appVersion, proto: typeof m.proto === "number" ? m.proto : 1, caps: Array.isArray(m.caps) ? m.caps : LEGACY_CAPS, legacy };
}

export function checkCompat(host: HostInfo | null): Compat {
  // Not known yet (not connected): nothing to say.
  if (!host) return { level: "ok", missing: [] };
  if (host.proto < MIN_DESKTOP_PROTO) return { level: "blocked", missing: [] };
  const missing = (Object.keys(CAP_LABELS) as RemoteCap[]).filter((c) => !QUIET_CAPS.includes(c) && !host.caps.includes(c));
  return { level: missing.length ? "partial" : "ok", missing };
}

/** Whether a feature can be offered: true while the desktop is not known yet, so nothing flickers away. */
export function supports(host: HostInfo | null, cap: RemoteCap): boolean {
  return !host || host.caps.includes(cap);
}
