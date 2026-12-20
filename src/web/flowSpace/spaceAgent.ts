// What Flowcode tells Flow's agent (contract 9.1): a continuous `view` of the screen and a set of actions, each doing
// what the matching button does (same functions, through `AgentDeps`). Flowcode hosts agents (`agent-host`, 9.2), so
// starting a session and typing a shell command are `out` actions: Flow's agent always asks the user first.
import type { RemoteEntry } from "../../remoteHosts/remoteHosts";
import type { ChatItem } from "../../chat/chatModel";
import type { GitStatus } from "../../git/gitStatus";
import type { ActionKind, ActionParam, SpaceAction } from "./spaceClient";
import { clean, cleanLines } from "./redact";

export const MAX_ACTIONS = 40;
export const MAX_PARAMS = 12;
/** Messages of the open chat in the view. */
export const VIEW_MESSAGES = 6;
const MESSAGE_CHARS = 280;
export type TabState = "idle" | "busy" | "waiting";
export type PanelName = "history" | "explorer" | "agent" | "browser";

/** What the actions need of the app; the real ones are built in `useSpace`, tests give fakes. */
export interface AgentDeps {
  entries(): RemoteEntry[];
  activeKey(): string | null;
  caps(): readonly string[];
  select(key: string): void;
  /** A terminal (running `command` when given) or a chat of `agent`, in `cwd`: what "new tab" does. */
  start(launch: { cwd?: string; agent?: string; command?: string }): void;
  rename(entry: RemoteEntry, label: string): Promise<boolean>;
  closeEntry(entry: RemoteEntry): void;
  /** Types into a terminal (the pty write the terminal view does). */
  input(ptyId: string, data: string): Promise<boolean>;
  /** The followed chat's own functions (its composer's queue, the model and mode switches), once its view is mounted. */
  chat(chatId: string): { send: (text: string) => void; setModel?: (id: string) => void; setMode?: (id: string) => void; items: () => ChatItem[] } | undefined;
  /** Last lines the terminal printed, null when none seen. */
  tail(ptyId: string, lines: number): string | null;
  git: { toplevel(path: string): Promise<string | null>; status(root: string): Promise<GitStatus> };
  panels: { current(): { sidebar: string | null; browser: boolean }; show(panel: PanelName): void };
  /** Resolves after the UI had time to follow a selection (a chat view mounts, a terminal streams). */
  settle(ms: number): Promise<void>;
}

export const entryTabId = (e: RemoteEntry) => (e.kind === "chat" ? e.chat.tabId : e.tab.tabId);
const entryCwd = (e: RemoteEntry) => (e.kind === "chat" ? e.chat.cwd : e.tab.cwd);
const entryLabel = (e: RemoteEntry) => (e.kind === "chat" ? e.chat.label : e.tab.label);
const folderKey = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const baseName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

export function stateOf(e: RemoteEntry): TabState {
  const s = e.kind === "chat" ? e.chat.status : e.tab.status;
  return s === "waiting" ? "waiting" : s === "busy" || s === "starting" ? "busy" : "idle";
}

/** The lines of the conversation the agent is told: who, and the words cleaned and cut. */
export function summarizeItems(items: ChatItem[], n = VIEW_MESSAGES): { role: string; text: string }[] {
  const out: { role: string; text: string }[] = [];
  for (let i = items.length - 1; i >= 0 && out.length < n; i--) {
    const it = items[i];
    if (it.type === "user") out.push({ role: "user", text: clean(it.text, MESSAGE_CHARS) });
    else if (it.type === "agent" && !it.parentToolUseId) out.push({ role: "agent", text: clean(it.text, MESSAGE_CHARS) });
    else if (it.type === "permission" && it.resolved === undefined) out.push({ role: "needs", text: clean(`permission: ${it.toolCall.title ?? "a tool"}`, MESSAGE_CHARS) });
    else if (it.type === "ask" && !it.resolved) out.push({ role: "needs", text: clean(`question: ${it.message}`, MESSAGE_CHARS) });
  }
  return out.reverse();
}

/** What the page shows now: never empty (the tabs may be, the section is always said). */
export function buildView(deps: Pick<AgentDeps, "entries" | "activeKey" | "chat" | "panels">): Record<string, unknown> {
  const entries = deps.entries();
  const active = entries.find((e) => e.key === deps.activeKey());
  const panels = deps.panels.current();
  const view: Record<string, unknown> = {
    section: active ? (active.kind === "chat" ? "chat" : "terminal") : "tabs",
    title: active ? clean(entryLabel(active) || baseName(entryCwd(active)), 60) : "Flowcode",
    activeTab: active ? entryTabId(active) : null,
    tabs: entries.slice(0, 40).map((e) => ({
      id: entryTabId(e),
      kind: e.kind === "chat" ? "chat" : "terminal",
      title: clean(entryLabel(e), 60),
      folder: clean(entryCwd(e), 120),
      state: stateOf(e),
      ...(e.kind === "chat" ? { agent: e.chat.agent } : e.tab.cli ? { agent: e.tab.cli } : {}),
    })),
    panel: { sidebar: panels.sidebar, browser: panels.browser },
  };
  if (active?.kind === "chat") {
    const chat = active.chat;
    view.chat = { agent: chat.agent, folder: clean(chat.cwd, 120), state: stateOf(active), messages: summarizeItems(deps.chat(chat.chatId)?.items() ?? []) };
  } else if (active?.kind === "pty") {
    view.terminal = { folder: clean(active.tab.cwd, 120), state: stateOf(active), ...(active.tab.cli ? { agent: active.tab.cli } : {}) };
  }
  return view;
}

const str = (description: string, extra: Partial<ActionParam> = {}): ActionParam => ({ type: "string", description, required: true, ...extra });
const num = (description: string): ActionParam => ({ type: "number", description, required: false });

function fail(message: string): never {
  throw new Error(message);
}

/** The tab an action names, by its id from the view; one that no longer exists is said so. */
function entryOf(deps: AgentDeps, tab: unknown): RemoteEntry {
  const id = String(tab ?? "");
  return deps.entries().find((e) => entryTabId(e) === id) ?? fail(`There is no tab "${id}". Ids are in the page's view.`);
}
type ChatEntry = Extract<RemoteEntry, { kind: "chat" }>;
type PtyEntry = Extract<RemoteEntry, { kind: "pty" }>;
function chatOf(deps: AgentDeps, tab: unknown): ChatEntry {
  const e = entryOf(deps, tab);
  return e.kind === "chat" ? e : fail("That tab is a terminal, not a chat.");
}
function ptyOf(deps: AgentDeps, tab: unknown): PtyEntry {
  const e = entryOf(deps, tab);
  return e.kind === "pty" ? e : fail("That tab is a chat, not a terminal.");
}
function textOf(v: unknown, what: string, max = 4000): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) fail(`${what} is empty.`);
  return s.slice(0, max);
}

/** A chat's functions, waiting a moment after bringing it to the front for its view to mount. */
async function chatApiOf(deps: AgentDeps, entry: ChatEntry) {
  let api = deps.chat(entry.chat.chatId);
  if (!api) {
    deps.select(entry.key);
    await deps.settle(1200);
    api = deps.chat(entry.chat.chatId);
  }
  return api;
}

export interface NamedAction extends SpaceAction {
  name: string;
}

/** The actions, in the order the agent sees them. Nothing runs until `run` is called. */
export function buildActions(deps: AgentDeps): NamedAction[] {
  const a = (name: string, kind: ActionKind, about: string, params: Record<string, ActionParam>, run: SpaceAction["run"]): NamedAction => ({ name, kind, about, params, run });
  const folder = () => str("Folder path, as in the view's tabs.");
  return [
    a("activate_tab", "move", "Bring a tab (chat or terminal) to the front.", { tab: str("Tab id from the view.") }, (args) => {
      const e = entryOf(deps, args.tab);
      deps.select(e.key);
      return `Showing "${entryLabel(e)}".`;
    }),
    a("open_folder", "move", "Show a folder: bring forward a tab already in it, or open a new terminal tab there.", { folder: folder() }, (args) => {
      const dir = textOf(args.folder, "folder", 500);
      const found = deps.entries().find((e) => folderKey(entryCwd(e)) === folderKey(dir));
      if (found) {
        deps.select(found.key);
        return `Showing the tab "${entryLabel(found)}" of that folder.`;
      }
      deps.start({ cwd: dir });
      return "Opening a new terminal tab in that folder.";
    }),
    a("open_history", "move", "Open the History panel (the sessions of the project in front).", {}, () => {
      deps.panels.show("history");
      return "History is open.";
    }),
    a("switch_panel", "move", "Show a side panel.", { panel: str("Which panel.", { enum: ["history", "explorer", "agent", "browser"] }) }, (args) => {
      const panel = String(args.panel) as PanelName;
      if (!["history", "explorer", "agent", "browser"].includes(panel)) fail("Unknown panel.");
      deps.panels.show(panel);
      return `Showing the ${panel} panel.`;
    }),
    a("read_terminal", "look", "Read the last lines a terminal tab printed (brings it to the front first when it has shown nothing yet).", { tab: str("Terminal tab id from the view."), lines: num("How many lines, default 40, at most 200.") }, async (args) => {
      const e = ptyOf(deps, args.tab);
      const n = Math.min(200, Math.max(1, Math.floor(Number(args.lines)) || 40));
      let out = deps.tail(e.tab.ptyId, n);
      if (out === null) {
        deps.select(e.key);
        await deps.settle(1500);
        out = deps.tail(e.tab.ptyId, n);
      }
      return out === null ? "The terminal has printed nothing the page has seen yet." : cleanLines(out, 400) || "(empty)";
    }),
    a("git_changes", "look", "Summarize the git changes of a folder: branch, ahead/behind and the changed files.", { folder: folder() }, async (args) => {
      const dir = textOf(args.folder, "folder", 500);
      const root = await deps.git.toplevel(dir);
      if (!root) return "That folder is not in a git repository.";
      const s = await deps.git.status(root);
      const files = (list: { path: string; status: string }[]) => list.slice(0, 40).map((c) => `${c.status} ${clean(c.path, 160)}`);
      return { branch: s.branch, upstream: s.upstream, ahead: s.ahead, behind: s.behind, staged: files(s.staged), unstaged: files(s.unstaged), untracked: files(s.untracked), conflicted: files(s.conflicted) };
    }),
    a("send_prompt", "edit", "Send a message to the agent of an existing chat tab. It is queued if the agent is busy, like in the composer.", { tab: str("Chat tab id from the view."), text: str("The message.") }, async (args) => {
      const e = chatOf(deps, args.tab);
      const msg = textOf(args.text, "text");
      const api = await chatApiOf(deps, e);
      if (!api) fail("The chat is not open yet; try again in a moment.");
      api.send(msg);
      return "Sent.";
    }),
    a("rename_tab", "edit", "Rename a tab.", { tab: str("Tab id from the view."), name: str("The new name.") }, async (args) => {
      const e = entryOf(deps, args.tab);
      const name = textOf(args.name, "name", 80);
      if (!(await deps.rename(e, name))) fail("The host did not take the new name.");
      return `Renamed to "${name}".`;
    }),
    a("set_model", "edit", "Change the model of a chat (an id the chat offers).", { tab: str("Chat tab id from the view."), model: str("Model id.") }, async (args) => {
      const e = chatOf(deps, args.tab);
      const id = textOf(args.model, "model", 200);
      const api = await chatApiOf(deps, e);
      if (!api?.setModel) fail("This chat cannot switch models.");
      api.setModel(id);
      return `Asked for the model "${id}".`;
    }),
    a("set_mode", "edit", "Change the mode of a chat (an id the chat offers, e.g. plan or default).", { tab: str("Chat tab id from the view."), mode: str("Mode id.") }, async (args) => {
      const e = chatOf(deps, args.tab);
      const id = textOf(args.mode, "mode", 200);
      const api = await chatApiOf(deps, e);
      if (!api?.setMode) fail("This chat cannot switch modes.");
      api.setMode(id);
      return `Asked for the mode "${id}".`;
    }),
    a("start_session", "out", "Start a new agent session (a chat) in a folder. Starts an agent that works on its own: the user is always asked first.", { agent: str("Agent id: claude, codex, gemini, opencode, cline, vibe."), folder: folder() }, (args) => {
      const agent = textOf(args.agent, "agent", 40);
      deps.start({ cwd: textOf(args.folder, "folder", 500), agent });
      return `Starting a ${agent} chat.`;
    }),
    a("run_command", "out", "Type a shell command into a terminal tab and run it. The user is always asked first.", { tab: str("Terminal tab id from the view."), command: str("One shell command line.") }, async (args) => {
      const e = ptyOf(deps, args.tab);
      const command = textOf(args.command, "command", 2000).replace(/[\r\n]+/g, " ");
      if (!(await deps.input(e.tab.ptyId, `${command}\r`))) fail("The command did not reach the terminal.");
      return "Typed and run. Read the terminal to see what it printed.";
    }),
    a("git_push", "out", "Run `git push` in a folder (in a plain terminal tab of it, or a new one). The user is always asked first.", { folder: folder() }, async (args) => {
      const dir = textOf(args.folder, "folder", 500);
      const shell = deps.entries().find((e): e is PtyEntry => e.kind === "pty" && !e.tab.cli && folderKey(e.tab.cwd) === folderKey(dir));
      if (shell) {
        if (!(await deps.input(shell.tab.ptyId, "git push\r"))) fail("The command did not reach the terminal.");
        return "Pushing in the terminal of that folder; read it to see the result.";
      }
      if (!deps.caps().includes("newTabShell")) fail("Open a terminal tab in that folder first.");
      deps.start({ cwd: dir, command: "git push" });
      return "Pushing in a new terminal tab; read it to see the result.";
    }),
    a("close_tab", "delete", "Close a tab. The chat or terminal in it ends.", { tab: str("Tab id from the view.") }, (args) => {
      const e = entryOf(deps, args.tab);
      deps.closeEntry(e);
      return `Closed "${entryLabel(e)}".`;
    }),
  ];
}

/** Whether a declared set honours the contract's limits. */
export function actionsWithinLimits(list: NamedAction[]): boolean {
  const kinds: ActionKind[] = ["look", "move", "edit", "out", "delete"];
  return list.length <= MAX_ACTIONS && list.every((x) => x.name && x.about && kinds.includes(x.kind) && Object.keys(x.params ?? {}).length <= MAX_PARAMS) && new Set(list.map((x) => x.name)).size === list.length;
}

/** Pushes the view whenever asked, but at most once per `ms` after the first (which goes at once, so Flow has a view
 * as soon as the page is up). `now()` pushes right away (a route changed). */
// The default timers are wrapped, not `{ set: setTimeout }`: called as `timers.set(...)` the browser's setTimeout gets
// `this === timers` and throws "Illegal invocation", which unmounted the whole app inside Flow.
const DEFAULT_TIMERS = { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (t: ReturnType<typeof setTimeout>) => clearTimeout(t) };

export function createViewPusher(
  push: () => void,
  ms = 300,
  timers: { set: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>; clear: (t: ReturnType<typeof setTimeout>) => void } = DEFAULT_TIMERS,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first = true;
  const now = () => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    first = false;
    push();
  };
  return {
    schedule() {
      if (first) return now();
      if (timer === undefined) timer = timers.set(now, ms);
    },
    now,
    cancel() {
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
  };
}

/** How long after the user last typed a write action of the agent is refused (typing stops the agent). */
export const TYPING_GRACE_MS = 2500;

/** Wraps the actions that write so they refuse when Flow stopped the agent or the user is typing. */
export function guardWrites(list: NamedAction[], lastTypedAt: () => number, now: () => number = Date.now): NamedAction[] {
  return list.map((x) =>
    x.kind === "look" || x.kind === "move"
      ? x
      : {
          ...x,
          run: (args, live) => {
            if (live.signal.aborted) throw new Error("Stopped by the user.");
            if (now() - lastTypedAt() < TYPING_GRACE_MS) throw new Error("The user is typing; stopped.");
            return x.run(args, live);
          },
        },
  );
}
