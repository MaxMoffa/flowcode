import { invoke } from "@tauri-apps/api/core";
import type { TerminalHandle } from "../terminal/Terminal";
import { isSafeSessionId } from "../agents/sessionId";
import type { AppTab, ChatTab, RotationMarker, TermTab } from "../tabs/types";
import { defaultAgentView, defaultOpensChat } from "../agentViews/defaultView";
import { getConfiguredShell } from "../terminal/TerminalSettingsContext";
import { toWindowsPath, toWslPath, wslDistroOfPath, wslDistroOfShell, wslShellId } from "../terminal/wslPath";
import { cliInstallCommand } from "../cli/cliInstallCommands";
import { basename, isWindowsPlatform } from "../lib/path";
import { withCodexLaunchFlags } from "../plugins/codexLaunch";
import { atShellPrompt } from "../terminal/shellDialect";
import { accountText, baseProfileId, profileForPath, type ProfileEntry } from "../profiles/profiles";
import type { AgentSession } from "../agents/agentSessions";
import { historySessionPath } from "../agents/historyDelete";
import { autoResumeMessage } from "../agents/autoResumeSettings";
import { newChatPane, type NewPane, type ResumeTarget } from "../tabs/chatPanes";
import { handoffPrompt } from "../../shared/handoff";
import type { SwitchInfo } from "../agentViews/types";
import { openProviderAuth } from "../profiles/providerAuth";
import { newTabId } from "../tabs/tabId";
import { makeTermTab, patchTermTab } from "../tabs/tabState";
import { AGENT_CLIS, CLI_INFO, cliOfPlugin, type AgentCli } from "../agents/cliInfo";
import type { DelegateInfo } from "../chat/chatModel";
import type { AgentLaunchCtx } from "./shellContext";
import { insertTabAt, resumeCommand } from "./tabHelpers";
import { lastSubmitAt } from "../terminal/ptyClient";
import { recordRecentAgent } from "../newtab/recentTerminals";
import type { DelegateParent, ChatCallbacks, OpenChatOptions } from "./types";

/** `tab` with the colour and group of `from` (what a tab taking another's place keeps of it). */
function withDeco<T extends AppTab>(tab: T, from: AppTab | undefined): T {
  if (!from || (!from.color && !from.group)) return tab;
  const next = { ...tab };
  if (from.color) next.color = from.color;
  if (from.group) next.group = from.group;
  return next;
}

/** `tabs` where the new tab `newId` takes `oldId`'s place, colour and group, and `oldId` is gone. Only when the id is unknown
 * (`newId` undefined) the first tab whose id isn't in `before` stands in for it. */
function takeOver(tabs: AppTab[], oldId: string, newId: string | undefined, before: ReadonlySet<string>): AppTab[] {
  const old = tabs.find((t) => t.id === oldId);
  const fresh = newId ? tabs.find((t) => t.id === newId && t.id !== oldId) : tabs.find((t) => !before.has(t.id) && t.id !== oldId);
  if (!old) return tabs;
  const out: AppTab[] = [];
  for (const t of tabs) {
    if (t === old) out.push(fresh ? withDeco(fresh, old) : t);
    else if (t !== fresh) out.push(t);
  }
  return fresh ? out : out.filter((t) => t !== old);
}

const ENTER = String.fromCharCode(13);

/** Starting agents: resuming sessions, chat tabs, delegate tabs, chat <-> terminal handoffs, CLI install/login checks. */
export function useAgentLaunch(S: AgentLaunchCtx) {
  const {
    addTab, allPlugins, automaticProfile, chatCallbacksRef, chatClosersRef, dropTerminal, explicitProfileRef,
    forgetTab, homeDir, latestRef, openHistoryTab, openTerminalWithCommand, patchChatTab, pendingCommandsRef,
    resumingRef, runInTabLike, setActiveTabId, setActiveTerminalId, setTabs, showChatSession, showPluginToast,
    switchingChatsRef, t, tabForeground, tabShell, termRefs, confirm,
  } = S;
  /** Opens a fresh terminal tab in `cwd`, resuming a specific agent session
   * the moment its shell is ready - used from the Agents sidebar for a
   * background/saved session (one this app has no open tab for), so
   * double-clicking it drops the user straight back into that chat instead
   * of a bare shell they'd have to resume by hand. */
  async function openAgentSession(cwd: string, sessionId: string, cli: AgentCli, wslDistro?: string, profileId?: string, at?: number, created?: (id: string) => void) {
    // Typed into a shell below: an id that isn't a plain token is never run.
    if (!isSafeSessionId(sessionId)) {
      console.warn("refusing to resume a session with an unexpected id", JSON.stringify(sessionId));
      return;
    }
    if (wslDistro) {
      // Saved inside WSL: resumed by the distro's own CLI, in a WSL tab
      // opened on that folder (`cwd` is a Linux path there). The
      // `--no-daemon` check is about Windows' Job Object - not WSL's concern.
      const command = await resumeCommand(cli, sessionId, false, profileId);
      const id = addTab(toWindowsPath(wslDistro, cwd), wslShellId(wslDistro));
      pendingCommandsRef.current.set(id, command);
      created?.(id);
      return;
    }
    const command = await resumeCommand(cli, sessionId, true, profileId);
    const id = newTabId("tab");
    pendingCommandsRef.current.set(id, command);
    setTabs((prev) => insertTabAt(prev, makeTermTab(id, cwd, { profileId }), at));
    setActiveTabId(id);
    setActiveTerminalId(id);
    created?.(id);
  }

  /** The agent view something picked in the History opens in: what a phone asked for, else the kind of tab the History
   * is shown for (a chat's opens a chat, a terminal's a terminal), else the default agent view. */
  function historyView(view?: "chat" | "terminal"): "chat" | "terminal" {
    if (view) return view;
    const { tabs: all, activeTabId: front } = latestRef.current;
    const kind = all.find((t) => t.id === front)?.kind;
    if (kind === "chat" || kind === "terminal") return kind;
    return defaultOpensChat() ? "chat" : "terminal";
  }

  /** The tab running agent session `sessionId` already: a chat (shown or in its background) or a terminal agent. */
  function tabWithSession(sessionId: string): AppTab | undefined {
    return latestRef.current.tabs.find((t) =>
      t.kind === "chat"
        ? t.sessionId === sessionId || (t.parked ?? []).some((p) => p.sessionId === sessionId)
        : t.kind === "terminal" && S.sessionByTab.get(t.id)?.session_id === sessionId,
    );
  }

  /** A saved session picked in the History (or from a phone): resumed in the view `historyView` picks. A session
   * already open in a tab brings that tab forward instead: two processes must never share one session. `inTab`: the chat
   * tab it was picked from; absent = the one in front here, null = none (a phone that named no chat: the one in front here may be
   * another project's). */
  function resumeAgentSession(cwd: string, sessionId: string, cli: AgentCli, wslDistro?: string, profileId?: string, lastActiveAt?: number, view?: "chat" | "terminal", inTab?: string | null) {
    const holder = sessionId ? tabWithSession(sessionId) : undefined;
    if (holder) {
      openHistoryTab(holder.id, holder.kind === "chat" ? sessionId : undefined);
      return;
    }
    const busyKey = `${cli}:${sessionId}`;
    if (resumingRef.current.has(busyKey)) return;
    resumingRef.current.add(busyKey);
    // Kept a moment past the start, until the new tab is in the strip for tabWithSession to find.
    const done = () => setTimeout(() => resumingRef.current.delete(busyKey), 1000);
    const { tabs: all, activeTabId: front } = latestRef.current;
    if (historyView(view) === "chat") {
      // Saved inside WSL: a chat in that distro, on the folder as Windows sees it (like the WSL terminal).
      const chatCwd = wslDistro ? toWindowsPath(wslDistro, cwd) : cwd;
      const shell = wslDistro ? wslShellId(wslDistro) : "host";
      // It shows in the chat tab it was picked from, whatever its agent, profile or folder: the conversation that tab had
      // keeps running in the background. A delegate's tab is its child's, and one taking over a terminal is still loading:
      // those never change conversation.
      const takes = (t: AppTab): t is ChatTab => t.kind === "chat" && !t.delegate && !t.handoffFrom;
      // Picked without a chat in front (a phone): a tab already on that folder with that agent and profile.
      const from = inTab === undefined ? front : inTab;
      const host = all.find((t): t is ChatTab => t.id === from && takes(t)) ?? all.find((t) => takes(t) && t.agent === cli && t.cwd === chatCwd && (t.profileId ?? null) === (profileId ?? null));
      if (host) {
        void showSessionInTab(host.id, sessionId, { agent: cli, profileId, cwd: chatCwd, shell }, lastActiveAt).finally(done);
        return;
      }
      // A session is loaded where it was saved (outside WSL or in its distro), whatever the default shell is.
      void openChatTab(cli, chatCwd, { profileId, shell, resume: { sessionId, lastActiveAt } }).finally(done);
      return;
    }
    void openAgentSession(cwd, sessionId, cli, wslDistro, profileId).finally(done);
  }

  /** Resumes `sessionId` in chat tab `tabId`. Another agent or profile than the tab's is checked first, like a new tab's. */
  async function showSessionInTab(tabId: string, sessionId: string, target: ResumeTarget, lastActiveAt?: number) {
    const find = () => latestRef.current.tabs.find((t): t is ChatTab => t.id === tabId && t.kind === "chat");
    const tab = find();
    if (!tab) return;
    const inWsl = !!wslDistroOfPath(target.cwd) || wslDistroOfShell(target.shell) !== undefined;
    const same = tab.agent === target.agent && (tab.profileId ?? null) === (target.profileId ?? null);
    if (!inWsl && !same) {
      if (!(await ensureCliReady(target.agent, target.profileId))) return;
      if (target.agent === "vibe") await invoke("vibe_ensure_model", { profile: target.profileId ?? null }).catch(() => {});
      // Closed meanwhile.
      if (!find()) return;
    }
    showChatSession(tabId, sessionId, lastActiveAt, target);
    setActiveTabId(tabId);
  }

  /** Marks a tab as owned by an about-to-launch agent CLI *before* it's
   * actually typed into the shell - see the `nestedShell: "agent"` doc
   * comment in tabs/types.ts. Set from here rather than waiting for a title
   * update to imply it, so there's no window between the launch command
   * landing and the tracking kicking in for a title update racing it to
   * claim a bogus cwd. */
  function markAgentLaunching(tabId: string) {
    setTabs((prev) => patchTermTab(prev, tabId, { nestedShell: "agent", wslDistro: undefined }));
  }

  /** The "X isn't installed" dialog, with a one-click install in a terminal. */
  async function offerCliInstall(cliBin: AgentCli) {
    const label = CLI_INFO[cliBin].label;
    const ok = await confirm({
      title: t("app.cli.notInstalled.title", { name: label }),
      message: t("app.cli.notInstalled.message", { name: label }),
      confirmLabel: t("app.cli.install"),
    });
    if (ok) openTerminalWithCommand(cliInstallCommand(cliBin, isWindowsPlatform()));
  }

  /** Before launching Claude Code / Codex / Mistral Vibe, offers a one-click install (if
   * missing) or login (if installed but signed out) in a fresh terminal
   * instead of the shortcut just quietly doing nothing useful. `check_cli_status`
   * (src-tauri/src/plugins.rs) does the actual detection. Resolves to whether
   * the CLI is ready to launch: true when it is installed and logged in, or
   * when detection itself failed (don't block the launch over it); false after
   * a dialog was shown. `profileId` is the account profile the CLI will run
   * under: its login state is the one checked, and the dedicated dialog uses
   * that same profile. */
  async function ensureCliReady(cliBin: AgentCli, profileId?: string): Promise<boolean> {
    let status: { installed: boolean; logged_in: boolean };
    try {
      status = await invoke("check_cli_status", { cli: cliBin, profile: profileId ?? null });
    } catch {
      // Detection itself failed - don't block the shortcut over it, just
      // fall back to the plain launch as before this check existed.
      return true;
    }

    if (!status.installed) {
      await offerCliInstall(cliBin);
      return false;
    }

    if (!status.logged_in) {
      return openProviderAuth(cliBin, profileId);
    }

    return true;
  }

  /** A CLI shortcut pressed in `tabId`. The project's default profile (see
   * src/profiles) decides which account the CLI should run under; a shell's
   * profile is fixed at spawn (env vars can't change on a running process),
   * so when the tab's own profile differs the CLI is started in a NEW tab
   * under the wanted one instead of being typed into this one. */
  async function checkCliAndMaybeLaunch(
    cliBin: AgentCli,
    launchCommand: string,
    term: TerminalHandle | undefined,
    tabId: string,
  ) {
    const tab = latestRef.current.tabs.find((t): t is TermTab => t.id === tabId && t.kind === "terminal");
    const wanted = tab?.cwd ? await profileForPath(tab.cwd) : null;
    // A WSL tab can't take a profile (the env vars don't reach the distro).
    // Only a project that *has* a default redirects: with none, the tab's own
    // profile (picked from the "+" menu, or a duplicated tab's) is respected.
    if (tab && wanted && tab.nestedShell !== "wsl" && wslDistroOfShell(tabShell(tab)) === undefined && wanted !== baseProfileId(tab.profileId)) {
      void launchAgentInNewTab(cliBin, tab.cwd, tabShell(tab), wanted);
      return;
    }
    // The default agent view decides how a shortcut starts the agent: as a
    // chat it gets a tab of its own. Chat is host-only, so a WSL or ssh tab
    // keeps running it in the terminal.
    if (tab && defaultOpensChat() && tab.nestedShell !== "wsl" && tab.nestedShell !== "remote" && wslDistroOfShell(tabShell(tab)) === undefined) {
      // A plain idle host shell hands its place to the chat; anything else keeps its tab.
      const idle = !tab.busy && !tab.nestedShell;
      void openChatTab(cliBin, tab.cwd, { profileId: (wanted && wanted !== baseProfileId(tab.profileId) ? wanted : tab.profileId) ?? undefined, replaceTabId: idle ? tabId : undefined });
      return;
    }
    if (await ensureCliReady(cliBin, tab?.profileId)) await launchInTab(cliBin, launchCommand, term, tabId);
  }

  /** Opens the dedicated provider dialog under this profile (Settings > Profiles). */
  async function loginProfile(profileId: string | null, cli: AgentCli) {
    // A login command for a CLI that isn't installed would only print "command
    // not found" in the terminal - offer the install instead.
    const installed = await invoke<{ installed: boolean }>("check_cli_status", { cli, profile: profileId })
      .then((s) => s.installed)
      .catch(() => true);
    if (!installed) {
      await offerCliInstall(cli);
      return;
    }
    await openProviderAuth(cli, profileId);
  }

  /** Starts `cli` in a NEW tab opened in `cwd` (the Agents panel's "+" menu: the
   * project folder). `shell` is the shell the
   * project's own tab runs. Uses the CLI plugin's command, which may carry the
   * user's flags. A WSL shell runs the distro's own CLI, so it skips the host
   * install check and the host-only flags, like `openAgentSession`. The new
   * tab runs under account profile `profileId` (default profile when
   * omitted) - ignored for WSL, where the env vars don't reach. Resolves to
   * whether the tab was opened (the CLI may be missing or signed out). Opens as
   * a chat tab when that is the default agent view (Settings > Agents), unless
   * `forceTerminal`. `at` is the strip index a plain (no `shell`) terminal tab
   * takes instead of the end. */
  async function launchAgentInNewTab(cli: AgentCli, cwd: string, shell?: string, profileId?: string, forceTerminal = false, at?: number, created?: (id: string) => void): Promise<boolean> {
    const started = await launchAgentInNewTabNow(cli, cwd, shell, profileId, forceTerminal, at, created);
    // A chat records itself in `openChatTab`.
    if (started && (forceTerminal || !defaultOpensChat() || wslDistroOfShell(shell) !== undefined)) recordRecentAgent(cwd, shell, "agent", cli);
    return started;
  }

  async function launchAgentInNewTabNow(cli: AgentCli, cwd: string, shell?: string, profileId?: string, forceTerminal = false, at?: number, created?: (id: string) => void): Promise<boolean> {
    let command = allPlugins.find((p) => cliOfPlugin(p.id) === cli)?.command ?? cli;
    if (wslDistroOfShell(shell) !== undefined) {
      const id = addTab(cwd, shell);
      pendingCommandsRef.current.set(id, command);
      created?.(id);
      return true;
    }
    // Opens in the default agent view; chat is host-only, so a WSL shell (above) never gets it.
    if (!forceTerminal && defaultOpensChat()) return openChatTab(cli, cwd, { profileId, onCreated: created });
    if (!(await ensureCliReady(cli, profileId))) return false;
    if (cli === "vibe") await invoke("vibe_ensure_model", { profile: profileId ?? null }).catch(() => {});
    if (cli === "codex") command = await withCodexLaunchFlags(command);
    if (shell) {
      // addTab also activates the new tab.
      const id = addTab(cwd, shell, false, profileId ?? null);
      pendingCommandsRef.current.set(id, command);
      created?.(id);
      return true;
    }
    const id = newTabId("tab");
    pendingCommandsRef.current.set(id, command);
    setTabs((prev) => insertTabAt(prev, makeTermTab(id, cwd, { profileId }), at));
    setActiveTabId(id);
    setActiveTerminalId(id);
    created?.(id);
    return true;
  }

  /** An agent picked on the new tab page: it starts in a new tab (see
   * `launchAgentInNewTab`) that takes the page's place, in its folder and
   * under its account profile (the folder's own project default, when the pick points elsewhere). A chip's `profileRef` (an account of the profile; null = the default profile's) overrides it. The page stays if the agent can't start. */
  async function launchAgentFromNewTab(tabId: string, cli: AgentCli, cwd?: string, shell?: string, profileRef?: string | null) {
    const tab = latestRef.current.tabs.find((t): t is TermTab => t.id === tabId && t.kind === "terminal");
    if (!tab?.newTab) return;
    const startDir = cwd || tab.cwd || homeDir;
    // A folder other than the one the page showed (a recent, a favorite, a
    // folder found by search) may have its own project default profile -
    // unless the profile was picked on purpose (as `launchFromNewTab` does).
    const wsl = !!wslDistroOfPath(startDir) || wslDistroOfShell(shell) !== undefined;
    const lookup = !wsl && !!cwd && cwd !== tab.cwd && !explicitProfileRef.current.has(tabId);
    const profile =
      profileRef !== undefined && !wsl
        ? (profileRef ?? undefined)
        : lookup
          ? ((await automaticProfile(tabId, startDir, false)) ?? tab.profileId)
          : tab.profileId;
    const before = new Set(latestRef.current.tabs.map((t) => t.id));
    let newId: string | undefined;
    if (!(await launchAgentInNewTab(cli, startDir, shell, profile, false, undefined, (id) => (newId = id)))) return;
    // The agent's tab takes the page's place in the strip, with its colour and group.
    setTabs((prev) => takeOver(prev, tabId, newId, before));
    forgetTab(tabId);
    setActiveTerminalId((active) => (active === tabId ? (latestRef.current.tabs.find((t) => t.kind === "terminal" && t.id !== tabId)?.id ?? "") : active));
  }

  /** Opens `cli` as a chat tab in `cwd` (the host file system), after the same
   * install/login check a terminal launch does. With `resume`, the tab resumes
   * that session (and takes its label) instead of starting a new one.
   * `replaceTabId` makes the chat take that terminal's place in the strip and
   * closes the terminal - only once the CLI is ready, so it stays otherwise;
   * `at` is the strip index to open at instead of the end. */
  async function openChatTab(
    cli: AgentCli,
    cwd: string,
    opts: OpenChatOptions = {},
  ): Promise<boolean> {
    const { profileId, viewId, resume, replaceTabId, at, shell, label, diagnosis, firstPrompt, background, onCreated, color, group } = opts;
    const inWsl = !!wslDistroOfPath(cwd) || wslDistroOfShell(shell) !== undefined;
    if (!inWsl && !(await ensureCliReady(cli, profileId))) return false;
    if (!inWsl && cli === "vibe") await invoke("vibe_ensure_model", { profile: profileId ?? null }).catch(() => {});
    const id = newTabId("chat");
    const tab: ChatTab = { kind: "chat", id, agent: cli, cwd, label: resume?.label ?? label ?? (basename(cwd) || CLI_INFO[cli].name), profileId, viewId: viewId ?? (defaultOpensChat() ? defaultAgentView() : undefined), shell: shell ?? getConfiguredShell(), sessionId: resume?.sessionId, handoffFrom: resume?.handoffFrom, talked: resume ? undefined : false, lastActiveAt: resume?.lastActiveAt, diagnosis, firstPrompt };
    if (color) tab.color = color;
    if (group) tab.group = group;
    setTabs((prev) => {
      // A chat taking a tab's place (or resuming a terminal that closes once it has loaded) keeps its colour and group.
      const source = prev.find((t) => t.id === (replaceTabId ?? resume?.handoffFrom));
      const placed = withDeco(tab, source);
      const next = insertTabAt(prev, placed, replaceTabId ? prev.findIndex((t) => t.id === replaceTabId) : at);
      return replaceTabId ? next.filter((t) => t.id !== replaceTabId) : next;
    });
    // `background`: the tab opens behind the one in front (the browser's toast offers the way to it).
    if (!background) setActiveTabId(id);
    if (replaceTabId) dropTerminal(replaceTabId);
    if (!background && !diagnosis) recordRecentAgent(cwd, shell, "chat", cli);
    onCreated?.(id);
    return true;
  }

  /** Starts a new conversation of `pane.agent` in chat tab `tabId` instead of a new tab: the one it shows goes on in the background and
   * stays in the History (see `newChatPane`). Resolves false, nothing changed, when the agent can't start or the tab can't take it. */
  async function startChatInTab(tabId: string, pane: NewPane): Promise<boolean> {
    // A delegate's tab is its child's; one taking over a terminal is still loading that session.
    const find = () => latestRef.current.tabs.find((x): x is ChatTab => x.id === tabId && x.kind === "chat" && !x.delegate && !x.handoffFrom);
    const tab = find();
    if (!tab) return false;
    const inWsl = !!wslDistroOfPath(tab.cwd) || wslDistroOfShell(tab.shell) !== undefined;
    if (!inWsl && !(await ensureCliReady(pane.agent, pane.profileId))) return false;
    if (!inWsl && pane.agent === "vibe") await invoke("vibe_ensure_model", { profile: pane.profileId ?? null }).catch(() => {});
    if (!find()) return false;
    setTabs((prev) => newChatPane(prev, tabId, pane));
    recordRecentAgent(tab.cwd, tab.shell, "chat", pane.agent);
    return true;
  }

  /** Moves chat tab `tabId` to another account of its agent: the profile changes, so the chat restarts on the same session. A divider is recorded. */
  async function switchChatAccount(tabId: string, toRef: string | null, info: SwitchInfo): Promise<boolean> {
    const tab = latestRef.current.tabs.find((x): x is ChatTab => x.id === tabId && x.kind === "chat");
    if (!tab) return false;
    // Never restart on a fresh session: the target account must hold this chat's session (WSL sessions can't be probed from here).
    // A manual pick on a chat that has no session yet has nothing to lose.
    if (info.sessionId && !info.wslDistro) {
      const saved = await invoke<boolean>("agent_session_saved", { cli: tab.agent, sessionId: info.sessionId, profile: toRef }).catch(() => true);
      if (!saved) {
        if (info.reason === "manual") showPluginToast(t("chat.rotation.unavailable"));
        return false;
      }
    } else if (!info.sessionId && info.reason !== "manual") {
      return false;
    }
    const now = latestRef.current.tabs.find((x): x is ChatTab => x.id === tabId && x.kind === "chat");
    if (!now) return false;
    const marker: RotationMarker = { at: Date.now(), reason: info.reason, afterUser: info.afterUser, fromCli: now.agent, fromRef: now.profileId ?? null, toCli: now.agent, toRef, resetAt: info.resetAt };
    patchChatTab(tabId, { profileId: toRef ?? undefined, rotations: [...(now.rotations ?? []), marker], accountSwitch: info.sessionId ? { fromRef: now.profileId ?? null } : undefined });
    return true;
  }

  /** The restart of an account switch ended. Ok: the strict resume is over. Failed: the tab returns to the account it left and its divider says so. */
  function settleChatAccountSwitch(tabId: string, ok: boolean) {
    const tab = latestRef.current.tabs.find((x): x is ChatTab => x.id === tabId && x.kind === "chat");
    if (!tab?.accountSwitch) return;
    if (ok) {
      patchChatTab(tabId, { accountSwitch: undefined });
      return;
    }
    const rotations = tab.rotations?.map((m, i, all) => (i === all.length - 1 ? { ...m, failed: true } : m));
    patchChatTab(tabId, { profileId: tab.accountSwitch.fromRef ?? undefined, accountSwitch: undefined, rotations });
  }

  /** Moves chat tab `tabId`'s work to another agent of its profile: a new conversation of `entry` takes the old one's place
   * in the same tab and is told where the old transcript is. False (nothing changed) when the transcript can't be located. */
  async function handoffChatAgent(tabId: string, entry: ProfileEntry, info: SwitchInfo): Promise<boolean> {
    const tab = latestRef.current.tabs.find((x): x is ChatTab => x.id === tabId && x.kind === "chat");
    if (!tab || !info.sessionId) return false;
    // Keep the whole old log under its session id: the new chat shows it above the divider.
    if (info.chatId) await invoke("chat_handoff_snapshot", { chatId: info.chatId }).catch(() => null);
    let path: string | null = null;
    try {
      path = (await historySessionPath({ cli: tab.agent, sessionId: info.sessionId, profile: tab.profileId ?? null, wslDistro: info.wslDistro ?? null })) || null;
    } catch {
      path = null;
    }
    const brief = info.brief?.trim() || undefined;
    if (!path && !brief) return false;
    const firstPrompt = handoffPrompt({ fromName: CLI_INFO[tab.agent].name, atLimit: info.reason === "limit", transcript: path, brief, resume: autoResumeMessage() });
    const marker: RotationMarker = {
      at: Date.now(),
      reason: info.reason,
      fromCli: tab.agent,
      fromRef: tab.profileId ?? null,
      toCli: entry.cli,
      toRef: entry.ref,
      resetAt: info.resetAt,
      prevSession: { cli: tab.agent, sessionId: info.sessionId, profileId: tab.profileId, cwd: tab.cwd, wslDistro: info.wslDistro ?? undefined },
      ...(brief ? { brief } : {}),
      mode: brief ? "summary" : "transcript",
    };
    const rotations = [...(tab.rotations ?? []).filter((m) => m.prevSession), marker];
    return startChatInTab(tabId, { agent: entry.cli, profileId: entry.ref ?? undefined, label: tab.label, firstPrompt, rotations, replace: true });
  }

  /** The account's name in the "continued with" toast: its sign-in, with the agent first when it is another one. */
  function entryName(entry: ProfileEntry, fromCli: AgentCli): string {
    const account = accountText(entry.ident, t("profiles.apiKey"), false);
    return entry.cli === fromCli ? (account ?? CLI_INFO[entry.cli].name) : [CLI_INFO[entry.cli].name, account].filter(Boolean).join(" · ");
  }

  /** Account rotation of a terminal tab at a usage limit: its agent continues under `entry`. Same agent: the tab is replaced by a
   * new terminal under that account (its pty env is fixed at spawn) that resumes the session and gets the auto-resume text once the
   * agent is up. Another agent: a chat of it takes the tab's place and reads the old transcript. False (nothing changed) when the
   * tab can't be rotated or the new account doesn't hold the session. */
  async function rotateTerminalAccount(tabId: string, entry: ProfileEntry, resetAt: number | null): Promise<boolean> {
    const tab = latestRef.current.tabs.find((x): x is TermTab => x.id === tabId && x.kind === "terminal");
    const session: AgentSession | undefined = S.sessionByTab.get(tabId);
    if (!tab || !session?.session_id || session.wsl_distro || !(AGENT_CLIS as readonly string[]).includes(session.cli)) return false;
    // WSL and ssh shells can't take a profile (the env vars don't reach them).
    if (tab.nestedShell === "wsl" || tab.nestedShell === "remote" || wslDistroOfShell(tabShell(tab)) !== undefined) return false;
    const cli = session.cli as AgentCli;
    const sessionId = session.session_id;
    if (!isSafeSessionId(sessionId) || switchingChatsRef.current.has(tabId)) return false;
    switchingChatsRef.current.add(tabId);
    try {
      const index = latestRef.current.tabs.findIndex((x) => x.id === tabId);
      const toast = () => showPluginToast(t("autoResume.rotated", { to: entryName(entry, cli) }));
      if (entry.cli !== cli) {
        let path: string;
        try {
          path = await historySessionPath({ cli, sessionId, profile: tab.profileId ?? null, wslDistro: null });
        } catch {
          return false;
        }
        if (!path) return false;
        const marker: RotationMarker = {
          at: Date.now(), reason: "limit", fromCli: cli, fromRef: tab.profileId ?? null, toCli: entry.cli, toRef: entry.ref, resetAt,
          prevSession: { cli, sessionId, profileId: tab.profileId, cwd: tab.cwd, wslDistro: undefined }, mode: "transcript",
        };
        const rotations = [marker];
        const opened = await openChatTab(entry.cli, session.cwd ?? tab.cwd, {
          profileId: entry.ref ?? undefined,
          replaceTabId: tabId,
          shell: "host",
          firstPrompt: handoffPrompt({ fromName: CLI_INFO[cli].name, atLimit: true, transcript: path, resume: autoResumeMessage() }),
          onCreated: (id) => patchChatTab(id, { rotations }),
        });
        if (opened) toast();
        return opened;
      }
      // The new account must hold this session: never a fresh one in its place.
      const saved = await invoke<boolean>("agent_session_saved", { cli, sessionId, profile: entry.ref }).catch(() => false);
      if (!saved) return false;
      if (cli === "vibe") await invoke("vibe_ensure_model", { profile: entry.ref }).catch(() => {});
      const command = await resumeCommand(cli, sessionId, true, entry.ref ?? undefined);
      // The stuck agent ends first and is waited for: two processes must never share one session.
      const oldPty = termRefs.current.get(tabId)?.getPtyId();
      if (oldPty) await invoke("end_pty_agent", { ptyId: oldPty }).catch(() => {});
      const id = newTabId("tab");
      const shell = tabShell(tab);
      if (shell) S.pendingShellOverrideRef.current.set(id, shell);
      pendingCommandsRef.current.set(id, command);
      const wasActive = latestRef.current.activeTabId === tabId;
      setTabs((prev) => {
        const at = prev.findIndex((x) => x.id === tabId);
        const old = prev.find((x) => x.id === tabId);
        const next = insertTabAt(prev, withDeco(makeTermTab(id, session.cwd ?? tab.cwd, { profileId: entry.ref ?? undefined }), old), at < 0 ? index : at);
        return next.filter((x) => x.id !== tabId);
      });
      if (wasActive) {
        setActiveTabId(id);
        setActiveTerminalId(id);
      }
      dropTerminal(tabId);
      toast();
      void wakeRotatedAgent(id, cli);
      return true;
    } finally {
      switchingChatsRef.current.delete(tabId);
    }
  }

  /** Types the auto-resume text into terminal `tabId` once the agent resumed there is up. The user taking over (typing first) or the tab going away cancels it. */
  async function wakeRotatedAgent(tabId: string, cli: AgentCli) {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // The agent of this pty, if it is running right now.
    const agentOf = async (ptyId: string) => {
      const sessions = await invoke<AgentSession[]>("list_agent_sessions").catch(() => [] as AgentSession[]);
      return sessions.find((s) => s.pty_id === ptyId && s.cli === cli);
    };
    // Enter pressed after the agent first showed up (the resume command's own Enter comes before) means the user took over.
    let base: number | null = null;
    for (let tries = 0; tries < 40; tries++) {
      await sleep(1500);
      const term = termRefs.current.get(tabId);
      if (!term || !latestRef.current.tabs.some((x) => x.id === tabId)) return;
      const ptyId = term.getPtyId();
      if (!ptyId) continue;
      const mine = await agentOf(ptyId);
      if (!mine) continue;
      base ??= lastSubmitAt(ptyId);
      if (lastSubmitAt(ptyId) > base) return;
      if (mine.status === "busy") continue;
      // The UI needs a moment after the process shows up before it takes input; everything is checked again right before typing.
      await sleep(2500);
      if (termRefs.current.get(tabId) !== term || term.getPtyId() !== ptyId || !latestRef.current.tabs.some((x) => x.id === tabId)) return;
      if (lastSubmitAt(ptyId) > base) return;
      // The agent exited to the shell (or is mid-turn again): nothing to continue.
      const still = await agentOf(ptyId);
      if (!still || still.status === "busy") return;
      if (termRefs.current.get(tabId) !== term || term.getPtyId() !== ptyId || lastSubmitAt(ptyId) > base) return;
      term.sendInput(autoResumeMessage());
      await sleep(250);
      if (termRefs.current.get(tabId) !== term || lastSubmitAt(ptyId) > base) return;
      term.sendInput(ENTER);
      return;
    }
  }

  /** The folder (and shell) a chat or terminal opened for the browser starts in: the tab the page belongs to (the
   * terminal that printed its dev server, or the one it was opened for), else the tab in front, else the home. */
  function browserHintFolder(hintTabId?: string): { cwd: string; shell?: string } {
    const { tabs: all, activeTabId: front } = latestRef.current;
    const pick = (id: string | undefined) => {
      const tab = all.find((x) => x.id === id);
      if (tab?.kind === "terminal" && tab.cwd && !tab.newTab) return { cwd: tab.cwd, shell: tabShell(tab) };
      if (tab?.kind === "chat" && tab.cwd) return { cwd: tab.cwd, shell: tab.shell };
      return null;
    };
    return pick(hintTabId) ?? pick(front) ?? { cwd: homeDir };
  }

  /** Opens the chat of a task `parentTabId`'s agent delegated, in a tab next to its orchestrator's (and the ones of its other
   * delegates). The tab attaches to the child's running chat; opening the same task again brings its tab to the front. */
  function openDelegateTab(parentTabId: string, delegate: DelegateInfo, wslDistro: string | null) {
    const { tabs: all } = latestRef.current;
    const open = all.find((t) => t.kind === "chat" && t.delegate?.taskId === delegate.taskId);
    if (open) {
      setActiveTabId(open.id);
      return;
    }
    const found = all.find((t) => t.id === parentTabId);
    // The orchestrator is a chat or a terminal tab (whose agent delegated through Flowcode's MCP tools).
    const parent: DelegateParent | null =
      found?.kind === "chat"
        ? { id: found.id, cwd: found.cwd, shell: found.shell, profileId: found.profileId, agent: found.agent }
        : found?.kind === "terminal"
          ? { id: found.id, cwd: found.cwd, shell: tabShell(found) ?? "host", profileId: undefined, agent: null }
          : null;
    if (!parent) return;
    const known = (AGENT_CLIS as readonly string[]).includes(delegate.agent) ? (delegate.agent as AgentCli) : parent.agent;
    if (!known) return;
    const agent: AgentCli = known;
    // A finished child may be one the backend already let go (it keeps only the last few): a tab would attach to
    // nothing, so its saved conversation resumes as a chat instead.
    const sessionId = delegate.childSessionId;
    if (sessionId && delegate.status !== "running" && delegate.status !== "waiting_for_user") {
      void invoke("chat_events", { chatId: delegate.childChatId, afterSeq: Number.MAX_SAFE_INTEGER }).then(
        () => attachDelegateTab(parent, delegate, agent, wslDistro),
        () => {
          const holder = tabWithSession(sessionId);
          if (holder) openHistoryTab(holder.id, holder.kind === "chat" ? sessionId : undefined);
          else void openChatTab(agent, parent.cwd, { profileId: agent === parent.agent ? parent.profileId : undefined, shell: parent.shell, resume: { sessionId, label: delegate.title || undefined } });
        },
      );
      return;
    }
    attachDelegateTab(parent, delegate, agent, wslDistro);
  }

  /** The tab of `openDelegateTab`, attached to the child's running chat. */
  function attachDelegateTab(parent: DelegateParent, delegate: DelegateInfo, agent: AgentCli, wslDistro: string | null) {
    const parentTabId = parent.id;
    const { tabs: all } = latestRef.current;
    // Asked twice while the check above ran: one tab.
    const open = all.find((t) => t.kind === "chat" && t.delegate?.taskId === delegate.taskId);
    if (open) {
      setActiveTabId(open.id);
      return;
    }
    const id = newTabId("chat");
    const tab: ChatTab = {
      kind: "chat",
      id,
      agent,
      cwd: parent.cwd,
      label: delegate.title || CLI_INFO[agent].name,
      profileId: parent.profileId,
      shell: parent.shell,
      group: all.find((t) => t.id === parentTabId)?.group,
      delegate: { chatId: delegate.childChatId, taskId: delegate.taskId, parentTabId, wslDistro },
    };
    // After the orchestrator and the delegate tabs already open next to it.
    const last = all.reduce((at, t, i) => (t.id === parentTabId || (t.kind === "chat" && t.delegate?.parentTabId === parentTabId) ? i : at), -1);
    setTabs((prev) => insertTabAt(prev, tab, last + 1 || undefined));
    setActiveTabId(id);
  }

  /** Per chat pane: callbacks whose identity never changes and that call the latest closures, so the memoized chat view skips App renders. */
  function stableChatCallbacks(key: string, latest: ChatCallbacks): ChatCallbacks {
    let entry = chatCallbacksRef.current.get(key);
    if (!entry) {
      const e = { latest, stable: {} as ChatCallbacks };
      const stable: Record<string, unknown> = {};
      for (const name of Object.keys(latest)) stable[name] = (...args: unknown[]) => (e.latest as unknown as Record<string, (...a: unknown[]) => unknown>)[name](...args);
      e.stable = stable as unknown as ChatCallbacks;
      entry = e;
      chatCallbacksRef.current.set(key, e);
    }
    entry.latest = latest;
    return entry.stable;
  }

  /** Ctrl+` in a chat: closes the chat (its view's unmount kills the agent, so
   * the session is free) and resumes that session in a terminal tab at the
   * chat's place. A null `sessionId` (no prompt sent yet: nothing on disk to
   * resume) starts a fresh agent there instead, and the chat stays if it
   * can't start. */
  function switchChatToTerminal(tab: ChatTab, sessionId: string | null, chatDistro?: string | null) {
    // Conversations parked in the background that are mid-turn end with the chat.
    const working = (latestRef.current.tabs.find((t): t is ChatTab => t.id === tab.id && t.kind === "chat")?.parked ?? []).filter((p) => p.status === "busy" || p.status === "waiting").length;
    if (working === 0) {
      doSwitchChatToTerminal(tab, sessionId, chatDistro);
      return;
    }
    void confirm({
      title: t("app.parkedBusy.title"),
      message: t("app.parkedBusy.message", { count: working }),
      confirmLabel: t("app.parkedBusy.confirm"),
      danger: true,
    }).then((ok) => {
      if (ok) doSwitchChatToTerminal(tab, sessionId, chatDistro);
    });
  }

  function doSwitchChatToTerminal(tab: ChatTab, sessionId: string | null, chatDistro?: string | null) {
    // A chat running in WSL keeps its sessions in the distro: the terminal is a WSL one there too.
    const distro = chatDistro || wslDistroOfShell(tab.shell) || null;
    const index = latestRef.current.tabs.findIndex((t) => t.id === tab.id);
    const at = index < 0 ? undefined : index;
    const before = new Set(latestRef.current.tabs.map((t) => t.id));
    // The terminal that took the chat's place has to be there already: it inherits the chat's colour and group.
    let newId: string | undefined;
    const created = (id: string) => {
      newId = id;
    };
    const dropChat = () => {
      setTabs((prev) => takeOver(prev, tab.id, newId, before));
      forgetTab(tab.id);
    };
    // An id `openAgentSession` would refuse: the chat stays as it is rather than closing for nothing.
    if (sessionId && !isSafeSessionId(sessionId)) {
      console.warn("refusing to resume a session with an unexpected id", JSON.stringify(sessionId));
      return;
    }
    if (sessionId) {
      // The chat's agent is killed first and waited for: two processes must never share one session.
      // The tab stays in place meanwhile, so the terminal still takes its spot.
      // A second Ctrl+` while the first waits must not open a second terminal.
      if (switchingChatsRef.current.has(tab.id)) return;
      switchingChatsRef.current.add(tab.id);
      const closer = chatClosersRef.current.get(tab.paneKey ?? tab.id);
      void (async () => {
        try {
          await closer?.close();
          // A session with no transcript on disk (the only prompt failed before it was saved) can't be resumed:
          // `claude --resume` / `codex resume` would just say it isn't found, so a fresh agent starts instead.
          // Not checked for WSL: its transcripts are in the distro, out of this check's reach (the chat was used, so it has one).
          const saved = distro ? true : await invoke<boolean>("agent_session_saved", { cli: tab.agent, sessionId, profile: tab.profileId ?? null }).catch(() => true);
          if (saved) {
            await openAgentSession(distro ? (toWslPath(distro, tab.cwd) ?? tab.cwd) : tab.cwd, sessionId, tab.agent, distro ?? undefined, tab.profileId, at, created);
            dropChat();
          } else if (await launchAgentInNewTab(tab.agent, tab.cwd, undefined, tab.profileId, true, at, created)) {
            dropChat();
          } else {
            // The chat's agent is gone and no terminal took over: the chat starts again.
            closer?.restart();
          }
        } finally {
          switchingChatsRef.current.delete(tab.id);
        }
      })();
      return;
    }
    // The chat's agent ends first (two Codex processes starting together trip over their state store); the fresh terminal then
    // goes in front of the chat, which closes.
    if (switchingChatsRef.current.has(tab.id)) return;
    switchingChatsRef.current.add(tab.id);
    const freshCloser = chatClosersRef.current.get(tab.paneKey ?? tab.id);
    void (async () => {
      try {
        await freshCloser?.close();
        if (await launchAgentInNewTab(tab.agent, tab.cwd, distro ? wslShellId(distro) : undefined, tab.profileId, true, at, created)) dropChat();
        else freshCloser?.restart();
      } finally {
        switchingChatsRef.current.delete(tab.id);
      }
    })();
  }

  /** The reverse of `switchChatToTerminal`: resumes the session in a chat tab.
   * The terminal's agent is ended first and waited for (two processes must
   * never share one session); the terminal tab stays, at its shell prompt,
   * until the chat has loaded (`finishHandoff`) and closes it. If the chat
   * can't, the session is resumed back in that terminal. Only host agents
   * whose session id is known, and not while the agent is busy. */
  function switchTerminalToChat(tabId: string, viewId?: string) {
    const tab = latestRef.current.tabs.find((t): t is TermTab => t.id === tabId && t.kind === "terminal");
    const session = S.sessionByTab.get(tabId);
    if (!tab || !session || session.status === "busy" || session.wsl_distro || !(AGENT_CLIS as readonly string[]).includes(session.cli)) return;
    // A second trigger while the agent is still being ended must not open a second chat.
    if (switchingChatsRef.current.has(tabId)) return;
    switchingChatsRef.current.add(tabId);
    const cli = session.cli as AgentCli;
    const sessionId = session.session_id;
    void (async () => {
      try {
        // An agent nobody prompted yet has no transcript to load (the chat would fail and the terminal be
        // sent back to a `--resume` that finds nothing): a fresh chat takes the terminal's place instead.
        // Codex has no thread at all until its first prompt: nothing to resume either.
        const saved = sessionId ? await invoke<boolean>("agent_session_saved", { cli, sessionId, profile: tab.profileId ?? session.profile ?? null }).catch(() => true) : false;
        if (!saved || !sessionId) {
          const at = latestRef.current.tabs.findIndex((t) => t.id === tabId);
          await openChatTab(cli, session.cwd ?? tab.cwd, { profileId: tab.profileId ?? session.profile ?? undefined, viewId, replaceTabId: tabId, shell: "host", at: at < 0 ? undefined : at });
          return;
        }
        // The terminal's agent was just in use.
        const resume = { sessionId, label: tab.label, handoffFrom: tabId, lastActiveAt: Date.now() };
        const ptyId = termRefs.current.get(tabId)?.getPtyId();
        if (ptyId) await invoke("end_pty_agent", { ptyId }).catch(() => {});
        // Opens at the terminal's index, so the chat sits where the terminal was once that closes.
        const at = latestRef.current.tabs.findIndex((t) => t.id === tabId);
        const opened = await openChatTab(cli, session.cwd ?? tab.cwd, { profileId: tab.profileId ?? session.profile ?? undefined, viewId, resume, shell: "host", at: at < 0 ? undefined : at });
        if (!opened) resumeInTerminal(tabId, cli, sessionId);
      } finally {
        switchingChatsRef.current.delete(tabId);
      }
    })();
  }

  /** Resumes `sessionId` again in terminal tab `tabId`, whose agent a handoff ended: the shell is back at its prompt. */
  function resumeInTerminal(tabId: string, cli: AgentCli, sessionId: string) {
    void resumeCommand(cli, sessionId, true, (latestRef.current.tabs.find((t) => t.id === tabId && t.kind === "terminal") as TermTab | undefined)?.profileId ?? undefined).then((command) => termRefs.current.get(tabId)?.runCommandSilently(command));
  }

  /** The chat resumed the session: the terminal it took over closes. */
  function finishHandoff(chatId: string, terminalId: string) {
    patchChatTab(chatId, { handoffFrom: undefined });
    setTabs((prev) => prev.filter((t) => t.id !== terminalId));
    dropTerminal(terminalId);
  }

  /** The chat couldn't resume the session: it goes away and the terminal resumes it again. */
  function failHandoff(chatId: string, error?: string | null) {
    const chat = latestRef.current.tabs.find((t): t is ChatTab => t.id === chatId && t.kind === "chat");
    const terminalId = chat?.handoffFrom;
    setTabs((prev) => prev.filter((t) => t.id !== chatId));
    forgetTab(chatId);
    if (terminalId && latestRef.current.tabs.some((t) => t.id === terminalId)) {
      setActiveTabId(terminalId);
      // The terminal's agent was ended for the handoff: it gets its session back.
      if (chat.sessionId && isSafeSessionId(chat.sessionId)) resumeInTerminal(terminalId, chat.agent, chat.sessionId);
    }
    // Why, when the agent said (Codex: the session is still in use elsewhere): not a silent failure.
    const detail = (error ?? "").replace(/^`[^`]*`:\s*/, "").replace(/^[a-z_]+:\s*/, "").trim().slice(0, 200);
    showPluginToast(detail ? `${t("agents.handoff.failed")} ${detail}` : t("agents.handoff.failed"));
  }

  /** Types the CLI's launch command into `tabId` when a shell is at its
   * prompt there, or runs it in a new tab alongside when something else
   * already owns that tab's input (see `runInTabLike`). */
  async function launchInTab(cliBin: AgentCli, launchCommand: string, term: TerminalHandle | undefined, tabId: string) {
    const fg = await tabForeground(tabId);
    // Mistral Large 4 isn't one of Vibe's own models yet: registered in its
    // config (and made the default, unless the user picked another) before
    // each launch - a no-op once it's there. This host's Vibe only, same as
    // the Codex flags below. Never in the way of the launch itself.
    if (cliBin === "vibe" && fg?.kind !== "wsl" && fg?.kind !== "remote") {
      const tab = latestRef.current.tabs.find((t): t is TermTab => t.id === tabId && t.kind === "terminal");
      await invoke("vibe_ensure_model", { profile: tab?.profileId ?? null }).catch(() => {});
    }
    // Codex on Windows runs with `--no-daemon`, or its background server pops
    // a console window per helper - see plugins/codexLaunch.ts. That's this
    // host's own codex: not one inside WSL or across ssh.
    const hostCodex = cliBin === "codex" && fg?.kind !== "wsl" && fg?.kind !== "remote";
    const command = hostCodex ? await withCodexLaunchFlags(launchCommand) : launchCommand;
    if (fg && !atShellPrompt(fg)) {
      markAgentLaunching(runInTabLike(tabId, command));
      return;
    }
    markAgentLaunching(tabId);
    term?.runCommandSilently(command);
    const tab = latestRef.current.tabs.find((t): t is TermTab => t.id === tabId && t.kind === "terminal");
    if (tab?.cwd) recordRecentAgent(tab.cwd, tabShell(tab), "agent", cliBin);
  }
  return {
    resumeAgentSession, checkCliAndMaybeLaunch, loginProfile, launchAgentInNewTab, launchAgentFromNewTab,
    openChatTab, startChatInTab, switchChatAccount, settleChatAccountSwitch, handoffChatAgent, rotateTerminalAccount, browserHintFolder, openDelegateTab, stableChatCallbacks, switchChatToTerminal,
    switchTerminalToChat, finishHandoff, failHandoff,
  };
}
