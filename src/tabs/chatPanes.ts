import type { AppTab, ChatPane, ChatTab, RotationMarker } from "./types";
import { newTabId } from "./tabId";
import { basename } from "../lib/path";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";

/** Patches a chat tab's fields as its view reports them. */
export function patchChatTab(tabs: AppTab[], id: string, patch: Partial<ChatTab>): AppTab[] {
  return tabs.map((t) => (t.id === id && t.kind === "chat" ? { ...t, ...patch } : t));
}

/** Patches one conversation of a chat tab: the shown one lives on the tab, a parked one in `parked`. */
export function patchChatPane(tabs: AppTab[], tabId: string, paneKey: string, patch: Partial<ChatPane>): AppTab[] {
  return tabs.map((t) => {
    if (t.id !== tabId || t.kind !== "chat") return t;
    if ((t.paneKey ?? t.id) === paneKey) return { ...t, ...patch };
    return t.parked ? { ...t, parked: t.parked.map((p) => (p.paneKey === paneKey ? { ...p, ...patch } : p)) } : t;
  });
}

/** `next` becomes the conversation shown in chat tab `t`; the one shown until now is parked, its agent keeps running (`park` false: it leaves the tab, so its agent ends). */
export function swapChatPane(t: ChatTab, next: ChatPane, park = true): ChatTab {
  const current: ChatPane = {
    paneKey: t.paneKey ?? t.id, agent: t.agent, cwd: t.cwd, shell: t.shell, profileId: t.profileId, label: t.label, sessionId: t.sessionId, viewId: t.viewId, status: t.status, talked: t.talked,
    lastActiveAt: t.lastActiveAt, acpVersion: t.acpVersion, rotations: t.rotations, firstPrompt: t.firstPrompt, diagnosis: t.diagnosis, rejoinChatId: t.rejoinChatId,
  };
  const others = (t.parked ?? []).filter((p) => p.paneKey !== next.paneKey);
  const moved = next.cwd !== undefined && next.cwd !== t.cwd;
  return {
    ...t,
    paneKey: next.paneKey,
    agent: next.agent,
    cwd: next.cwd ?? t.cwd,
    shell: next.cwd === undefined ? t.shell : next.shell,
    ...(moved ? { explorerPath: undefined, historyCwd: t.historyCwd ?? t.cwd } : {}),
    profileId: next.profileId,
    label: next.label,
    sessionId: next.sessionId,
    viewId: next.viewId,
    status: next.status,
    talked: next.talked,
    lastActiveAt: next.lastActiveAt,
    acpVersion: next.acpVersion,
    rotations: next.rotations,
    firstPrompt: next.firstPrompt,
    diagnosis: next.diagnosis,
    rejoinChatId: next.rejoinChatId,
    accountSwitch: undefined,
    parked: park ? [...others, current] : others,
  };
}

/** What a saved conversation is resumed with in a chat tab; absent = like the one shown. */
export interface ResumeTarget {
  agent: AgentCli;
  profileId?: string;
  cwd: string;
  shell?: string;
}

/** Shows `sessionId` in chat tab `tabId`: a parked conversation of it is swapped in, otherwise a new one
 * starts resuming it (as `target` says). The one shown goes on in the background, unless nothing was ever said in it. */
export function showChatSession(tabs: AppTab[], tabId: string, sessionId: string, lastActiveAt?: number, target?: ResumeTarget): AppTab[] {
  return tabs.map((t) => {
    if (t.id !== tabId || t.kind !== "chat" || t.sessionId === sessionId) return t;
    const found = t.parked?.find((p) => p.sessionId === sessionId);
    const { agent, profileId, cwd, shell } = target ?? t;
    return swapChatPane(t, found ?? { paneKey: newTabId("chat"), agent, profileId, cwd, shell, label: basename(cwd) || CLI_INFO[agent].name, sessionId, viewId: t.viewId, lastActiveAt }, !isUntouched(t));
  });
}

/** Nothing was ever said in the conversation shown: there is nothing to keep in the background. */
const isUntouched = (t: ChatTab) => t.talked === false && t.status !== "busy" && t.status !== "waiting";

/** What a fresh conversation in a chat tab is started with; absent = like the one shown. */
export interface NewPane {
  agent: AgentCli;
  profileId?: string;
  label?: string;
  firstPrompt?: string;
  rotations?: RotationMarker[];
  /** The conversation shown ends instead of going on in the background (it was handed over to this one). */
  replace?: boolean;
}

/** Starts a fresh conversation in chat tab `tabId`. The one shown keeps running in the background, unless nothing was ever said in it. */
export function newChatPane(tabs: AppTab[], tabId: string, pane?: NewPane): AppTab[] {
  return tabs.map((t) => {
    if (t.id !== tabId || t.kind !== "chat") return t;
    const { agent, profileId, label, firstPrompt, rotations, replace } = pane ?? { agent: t.agent, profileId: t.profileId };
    return swapChatPane(t, { paneKey: newTabId("chat"), agent, profileId, label: label ?? (basename(t.cwd) || CLI_INFO[agent].name), viewId: t.viewId, talked: false, firstPrompt, rotations }, !replace && !isUntouched(t));
  });
}
