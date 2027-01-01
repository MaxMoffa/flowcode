// DEV ONLY: chat sessions for the mock. Four chats - one waiting for a
// permission (with a diff and a plan in its history), one waiting for an
// answer to a question (then to a two-question form), one busy, one idle -
// that answer the chat messages the way the desktop does, in miniature.
import { emit } from "@tauri-apps/api/event";

const WINDOW = "w1";

const modes = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "plan", name: "Plan" },
    { id: "acceptEdits", name: "Accept edits" },
  ],
};

type Info = Record<string, unknown> & { chatId: string; status: string };
type Ev = Record<string, unknown> & { kind: string };

const infos: Info[] = [
  { chatId: "c1", tabId: "tc1", window: WINDOW, label: "Banner di riconnessione", agent: "claude", cwd: "C:/Users/massi/Progetti/flowcode", sessionId: "7f3c9e2a-41d0-4b6e-9a3a-2f6d1c8e5b10", status: "waiting", modes },
  { chatId: "c4", tabId: "tc4", window: WINDOW, label: "Scelta del database", agent: "claude", cwd: "C:/Users/massi/Progetti/api", sessionId: "d4a1c3f0-5b7e-42a9-8c16-9e0b7f2a6d41", status: "waiting", modes },
  { chatId: "c2", tabId: "tc2", window: WINDOW, label: "Documentazione API", agent: "codex", cwd: "C:/Users/massi/api", sessionId: "b21e07aa-91c4-48e3-8d0f-3a7c55d0e9f2", status: "busy" },
  { chatId: "c3", tabId: "tc3", window: "w2", label: "Idee", agent: "gemini", cwd: "C:/Users/massi/Progetti/docs", sessionId: "0c5a8d41-6e2b-4f7a-b3c9-e84d1a27f6b3", status: "idle" },
  { chatId: "c5", tabId: "tc5", window: "w2", label: "Prova OpenCode", agent: "opencode", cwd: "C:/Users/massi/Progetti/lab", sessionId: "ses_5a1c0e7d3b2fXk9", status: "idle" },
];

const update = (sessionUpdate: string, rest: Record<string, unknown>): Ev => ({ kind: "update", update: { sessionUpdate, ...rest } });
const text = (sessionUpdate: string, chunk: string): Ev => update(sessionUpdate, { content: { type: "text", text: chunk } });

const pic = (fill: string, label: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="${fill}"/><text x="320" y="210" font-size="40" text-anchor="middle" fill="#fff" font-family="sans-serif">${label}</text></svg>`)}`;
const image = (sessionUpdate: string, fill: string, label: string): Ev => update(sessionUpdate, { content: { type: "image", uri: pic(fill, label), mimeType: "image/svg+xml" } });

/** The form schema of the agent's questions (an ACP elicitation, as AskUserQuestion is sent). */
const askSchema = (qs: { header: string; text: string; multi?: boolean; options: [string, string?][] }[]) => ({
  type: "object",
  properties: Object.fromEntries(
    qs.map((q, n) => {
      const opts = q.options.map(([label, description]) => ({ const: label, title: label, ...(description ? { description } : {}) }));
      return [`question_${n}`, { title: q.header, description: q.text, ...(q.multi ? { type: "array", items: { anyOf: opts } } : { type: "string", oneOf: opts }) }];
    }),
  ),
});

/** What the agent offers on "/": one of each kind, with a long description and an argument hint. */
const commandsUpdate = update("available_commands_update", {
  availableCommands: [
    { name: "compact", description: "Clear conversation history but keep a summary in context", input: { hint: "summary instructions" } },
    { name: "review", description: "Review a pull request", input: { hint: "PR number" } },
    { name: "usage", description: "Show plan usage limits" },
    { name: "code-review", description: "Review the current diff, or a PR number, branch or path target, for correctness bugs at the effort level given first. With no level given, it reuses the level you typed last. Pass --comment to post findings as inline PR comments, or --fix to apply them to the working tree.", input: { hint: "level target" } },
    { name: "simplify", description: "Review the changed code for reuse, simplification and efficiency, then apply the fixes." },
    { name: "caveman:compress", description: "Compress memory files to save input tokens.", input: { hint: "filepath" } },
    { name: "mcp:github:create_issue", description: "Create a new issue in a GitHub repository" },
  ],
});

const fewModels = { currentModelId: "opus", availableModels: [{ modelId: "opus", name: "Opus 5.5" }, { modelId: "sonnet", name: "Sonnet 5.5" }] };
// "?models=many" in the dev URL gives a long "Provider/Model" list, to see the grouped model picker.
const manyModels = {
  currentModelId: "anthropic/claude-sonnet-5.5",
  availableModels: [
    ["anthropic", "claude-opus-5.5", "Claude Opus 5.5"],
    ["anthropic", "claude-sonnet-5.5", "Claude Sonnet 5.5"],
    ["anthropic", "claude-haiku-5.5", "Claude Haiku 5.5"],
    ["anthropic", "claude-opus-4.1", "Claude Opus 4.1"],
    ["openai", "gpt-6", "GPT-6"],
    ["openai", "gpt-6-mini", "GPT-6 mini"],
    ["openai", "gpt-5-codex", "GPT-5 Codex"],
    ["google", "gemini-3-pro", "Gemini 3 Pro"],
    ["google", "gemini-3-flash", "Gemini 3 Flash"],
    ["qwen", "qwen3-coder", "Qwen3 Coder"],
  ].map(([p, id, n]) => ({ modelId: `${p}/${id}`, name: `${p[0].toUpperCase()}${p.slice(1)}/${n}` })),
};
const mockModels = new URLSearchParams(location.search).get("models") === "many" ? manyModels : fewModels;

/** What c1 waits on: a CI run with its jobs and a test command whose output counts; a shorter run that just passed leaves its line. */
const waitsEv = (...waits: Record<string, unknown>[]): Ev => ({ kind: "ext", method: "_flowcode/waits", params: { waits } });
const ago = (seconds: number) => Date.now() - seconds * 1000;
const job = (name: string, state: string, ran: number, expected: number) => ({ name, state, startedAt: state === "queued" ? null : ago(ran), endedAt: state === "ok" ? Date.now() : null, stepsDone: state === "ok" ? 8 : 3, stepsTotal: 8, expectedMs: expected * 1000 });
const lintWait = { id: "ci:1", kind: "ci", toolCallId: null, title: "Lint · master", state: "running", startedAt: ago(540), endedAt: null, estimate: null, jobs: null, url: "https://github.com/example/flowcode/actions/runs/1" };
const ciWait = {
  id: "ci:2", kind: "ci", toolCallId: null, title: "CI · master", state: "running", startedAt: ago(380), endedAt: null,
  estimate: { low: 740_000, mid: 800_000, high: 1_056_000, runs: 12 },
  jobs: [job("Frontend", "ok", 380, 90), job("Rust · ubuntu", "ok", 380, 300), job("Rust · macOS", "running", 380, 420), job("Rust · Windows con il nome di un job molto lungo (windows-latest, stable, x86_64-pc-windows-msvc)", "running", 380, 800)],
  url: "https://github.com/example/flowcode/actions/runs/2",
};
const testWait = { id: "cmd:w1", kind: "command", toolCallId: "w1", title: "cd C:/Users/massi/Progetti/flowcode && npm run test -- --reporter=verbose --coverage --outputFile=C:/Users/massi/Progetti/flowcode/coverage/un-percorso-senza-spazi-davvero-lunghissimo-che-non-va-mai-a-capo.json src/chat", state: "running", startedAt: ago(48), endedAt: null, estimate: null, jobs: null, url: null };

const history: Record<string, Ev[]> = {
  c1: [
    { kind: "user", text: "Il banner di riconnessione resta visibile dopo che il collegamento torna online. Puoi sistemarlo?" },
    text("agent_message_chunk", "Guardo come `Reconnect.tsx` decide quando nascondere il banner. "),
    text("agent_message_chunk", "Prima leggo il file, poi **correggo** la condizione."),
    update("tool_call", { toolCallId: "t1", title: "Read mobile/src/Reconnect.tsx", kind: "read", status: "completed" }),
    text("agent_message_chunk", "\n\nIl banner dipende da `phase`, che non viene azzerato quando lo stato torna `online`:\n\n- `phase` resta `waiting`\n- `attempt` non riparte da zero\n\nCambio la condizione e aggiorno lo stato."),
    update("plan", {
      entries: [
        { content: "Leggere Reconnect.tsx", status: "completed" },
        { content: "Azzerare phase e attempt quando torna online", status: "in_progress" },
        { content: "Eseguire i test", status: "pending" },
      ],
    }),
    update("tool_call", {
      toolCallId: "t2",
      title: "Edit mobile/src/remote.ts",
      kind: "edit",
      status: "completed",
      content: [
        {
          type: "diff",
          path: "mobile/src/remote.ts",
          oldText: 'set({ status, hostName, error, phase, attempt, retryAt });\nconst online = status === "online";\nreturn online;',
          newText: 'set({ status, hostName, error, ...(status === "online" ? { phase: undefined, attempt: 0 } : { phase, attempt }), retryAt });\nconst online = status === "online";\nif (online) clearRetry();\nreturn online;',
        },
      ],
    }),
    update("tool_call", { toolCallId: "bg1", title: "npm run dev", kind: "execute", status: "completed", toolName: "Bash", rawInput: { command: "npm run dev", description: "Dev server Vite", run_in_background: true }, startedAt: Date.now() - 84000, content: [{ type: "content", content: { type: "text", text: "Command running in background with ID: bash_1" } }] }),
    update("tool_call", { toolCallId: "bg2", title: "cargo check", kind: "execute", status: "completed", toolName: "Bash", rawInput: { command: "cargo check --manifest-path src-tauri/Cargo.toml", description: "Controllo del backend Rust", run_in_background: true }, startedAt: Date.now() - 42000, content: [{ type: "content", content: { type: "text", text: "Command running in background with ID: bash_2" } }] }),
    update("tool_call", { toolCallId: "bg3", title: "BashOutput", kind: "other", status: "completed", toolName: "BashOutput", rawInput: { bash_id: "bash_1" }, content: [{ type: "content", content: { type: "text", text: "> flowcode@0.27.0 dev\n> vite\n\n  VITE v8.3.0  ready in 312 ms\n\n  ➜  Local:   http://localhost:1420/\n14:32:08 [vite] page reload src/App.tsx" } }] }),
    waitsEv(lintWait),
    waitsEv({ ...lintWait, state: "ok", endedAt: Date.now() }, ciWait),
    update("tool_call", { toolCallId: "w1", title: "npm run test", kind: "execute", status: "in_progress", toolName: "Bash", rawInput: { command: "npm run test" }, startedAt: ago(48), content: [{ type: "content", content: { type: "text", text: "> vitest run\n\n ✓ src/chat (24%)\n Tests  318/1284" } }] }),
    waitsEv({ ...lintWait, state: "ok", endedAt: Date.now() }, ciWait, testWait),
    text("agent_message_chunk", "I controlli girano in background: intanto continuo con il resto. Ho sistemato il reset di phase e attempt, ora ricontrollo i punti in cui `status` torna online e aggiorno i test della riconnessione.\n\nAppena `cargo check` finisce guardo il risultato e ti dico com'è andata."),
    { kind: "permission", requestId: "r1", toolCall: { toolCallId: "t3", title: "npm run build", kind: "execute", status: "pending" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] },
  ],
  c2: [
    { kind: "user", text: "Scrivi la documentazione dell'endpoint /orders." },
    text("agent_message_chunk", "Leggo i controller degli ordini per elencare i parametri."),
    update("tool_call", { toolCallId: "t1", title: "grep -r \"orders\" src/", kind: "search", status: "in_progress" }),
  ],
  c4: [
    { kind: "user", text: "Aggiungi la persistenza alle API degli ordini." },
    text("agent_message_chunk", "Prima di scrivere codice mi serve una scelta."),
    { kind: "ask", requestId: "q1", message: "Quale database vuoi usare?", schema: askSchema([{ header: "Database", text: "Quale database vuoi usare?", options: [["SQLite (Recommended)", "Un file, nessun server"], ["PostgreSQL", "Server dedicato, più scalabile"], ["MySQL"]] }]) },
  ],
  c3: [
    { kind: "user", text: "Dammi tre nomi per l'app." },
    update("tool_call", { toolCallId: "t9", title: "browser_take_screenshot", kind: "other", status: "completed", content: [{ type: "content", content: { type: "image", uri: pic("#4f6e3a", "screenshot"), mimeType: "image/svg+xml" } }] }),
    image("agent_message_chunk", "#7a4f2a", "agent image"),
    text("agent_message_chunk", "Ecco tre idee:\n\n1. **Flowcode Pocket**\n2. **Tasca**\n3. **Pilota**"),
    { kind: "turnEnd", stopReason: "end_turn" },
  ],
};

const logs = new Map<string, Ev[]>();
let newChats = 0;
const seqs = new Map<string, number>();
let started = false;

let mockConnectors = [
  { id: "claude|user|github", name: "github", agent: "claude", scope: "user" as const, on: true, needsLogin: false, file: "~/.claude.json" },
  { id: "claude|user|playwright", name: "playwright", agent: "claude", scope: "user" as const, on: true, needsLogin: false, file: "~/.claude.json" },
  { id: "claude|user|sentry", name: "sentry", agent: "claude", scope: "user" as const, on: false, needsLogin: true, file: "~/.claude.json" },
  { id: "claude|project|context7", name: "context7", agent: "claude", scope: "project" as const, on: true, needsLogin: false, file: "flowcode/.mcp.json" },
  { id: "claude|local|postgres", name: "postgres", agent: "claude", scope: "local" as const, on: false, needsLogin: false, file: "~/.claude.json" },
];

function append(chatId: string, ev: Ev): Ev {
  const seq = (seqs.get(chatId) ?? 0) + 1;
  seqs.set(chatId, seq);
  const full = { ...ev, seq, at: Date.now() };
  logs.set(chatId, [...(logs.get(chatId) ?? []), full]);
  return full;
}

function init() {
  if (started) return;
  started = true;
  for (const [chatId, evs] of Object.entries(history)) [commandsUpdate, ...evs].forEach((e) => append(chatId, e));
  for (const info of infos) info.models = mockModels;
}

const setStatus = (chatId: string, status: string) => {
  const info = infos.find((i) => i.chatId === chatId);
  if (info) info.status = status;
  void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]);
};

/** Appends events to a chat and streams them as the desktop would to a follower. */
function push(chatId: string, evs: Ev[]) {
  const full = evs.map((e) => append(chatId, e));
  void emit("remote://msgs", [{ t: "chatevents", chatId, events: full, replay: false }]);
}

const later = (ms: number, fn: () => void) => setTimeout(fn, ms);

/** The mock's goal per chat (`/goal <text>` in a prompt): it completes by itself ~6 s after it is active. */
const goals = new Map<string, { objective: string; status: string; setAt: number; timer?: ReturnType<typeof setTimeout> }>();

function pushGoal(chatId: string) {
  const g = goals.get(chatId);
  const actions = ["pause", "resume", "clear"];
  const params = g
    ? { goal: { objective: g.objective, status: g.status, setAt: g.setAt, iterations: g.status === "complete" ? 3 : null, durationMs: g.status === "complete" ? 6000 : null, tokens: null, reason: g.status === "complete" ? "Tutti i test passano." : null }, actions }
    : { goal: null, actions };
  push(chatId, [{ kind: "ext", method: "_flowcode/goal", params }]);
}

function armGoal(chatId: string) {
  const g = goals.get(chatId);
  if (!g) return;
  clearTimeout(g.timer);
  if (g.status !== "active") return;
  g.timer = later(6000, () => {
    g.status = "complete";
    pushGoal(chatId);
  });
}

/** Sends what the dev server pretends the desktop sends on connect. */
export async function chatMockConnect() {
  init();
  await emit("remote://msgs", [{ t: "chats", chats: [...infos] }]);
}

export const chatMockCaps = ["chat", "agentViews", "agentInsight", "chatModel", "chatDefaults", "chatClear", "chatRename", "chatCloseTab", "chatCacheInfo", "chatGoal", "chatAttach", "chatConnectors", "chatInTab", "historyDelete"];

export const mockViews = [
  {
    id: "mock-timeline",
    kind: "agentView",
    apiVersion: 1,
    label: "Timeline",
    labels: { it: "Cronologia", en: "Timeline" },
    entry: "index.html",
    transport: "acp",
    devices: ["phone", "tablet"],
    permissions: ["send", "cancel", "setMode"],
    hash: "0".repeat(64),
    files: [{ path: "index.html", size: 1200 }],
  },
];

export function chatMock(msg: { t?: string; chatId?: string; text?: string; afterSeq?: number; optionId?: string | null; requestId?: string; action?: string; content?: Record<string, unknown>; cli?: string; cwd?: string; inChat?: string; sessionId?: string; label?: string; modeId?: string; ptyId?: string; id?: string; on?: boolean; kind?: string; value?: string | null } | undefined) {
  if (!msg?.t) return;
  init();
  const { chatId = "" } = msg;
  switch (msg.t) {
    case "chatopen": {
      const past = (logs.get(chatId) ?? []).filter((e) => (e.seq as number) > (msg.afterSeq ?? 0));
      later(60, () => void emit("remote://msgs", [{ t: "chatevents", chatId, events: past, replay: true }]));
      break;
    }
    case "chatgoal": {
      const g = goals.get(chatId);
      if (msg.action === "clear") {
        if (g) clearTimeout(g.timer);
        goals.delete(chatId);
      } else if (g) {
        g.status = msg.action === "pause" ? "paused" : "active";
        armGoal(chatId);
      }
      pushGoal(chatId);
      break;
    }
    case "chatprompt":
      if (msg.text?.startsWith("/goal ")) {
        goals.set(chatId, { objective: msg.text.slice(6).trim(), status: "active", setAt: Date.now() });
        later(200, () => pushGoal(chatId));
        armGoal(chatId);
      }
      setStatus(chatId, "busy");
      later(150, () => push(chatId, [{ kind: "user", text: msg.text ?? "" }]));
      later(900, () => push(chatId, [text("agent_message_chunk", "Ricevuto. ")]));
      later(1500, () => push(chatId, [text("agent_message_chunk", "Ci lavoro subito."), { kind: "turnEnd", stopReason: "end_turn" }]));
      later(1600, () => setStatus(chatId, "idle"));
      break;
    case "chatpermission":
      push(chatId, [{ kind: "permissionResolved", requestId: msg.requestId, optionId: msg.optionId ?? null }]);
      setStatus(chatId, "busy");
      later(700, () => push(chatId, [update("tool_call", { toolCallId: "t3", title: "npm run build", kind: "execute", status: "completed", content: [{ type: "content", content: { type: "text", text: "vite v5 building...\n✓ 142 modules transformed.\nbuilt in 2.31s" } }] })]));
      later(1300, () => push(chatId, [text("agent_message_chunk", "\n\nLa build passa: il banner sparisce appena il collegamento torna online."), { kind: "turnEnd", stopReason: "end_turn" }]));
      later(1400, () => setStatus(chatId, "idle"));
      break;
    case "chatask":
      push(chatId, [{ kind: "askResolved", requestId: msg.requestId, action: msg.action, ...(msg.content ? { content: msg.content } : {}) }]);
      if (msg.requestId === "q1" && msg.action === "accept") {
        // The first answer brings a two-question form (a single and a multi-select one).
        later(500, () =>
          push(chatId, [
            { kind: "ask", requestId: "q2", message: "Due domande sul progetto", schema: askSchema([
              { header: "ORM", text: "Quale ORM preferisci?", options: [["Prisma (Recommended)", "Schema dichiarativo"], ["Drizzle"], ["Nessuno", "Query scritte a mano"]] },
              { header: "Estensioni", text: "Quali funzioni servono?", multi: true, options: [["Migrazioni"], ["Seed di prova", "Dati di esempio per i test"], ["Backup notturno"]] },
            ]) },
          ]),
        );
      } else {
        setStatus(chatId, "busy");
        later(700, () => push(chatId, [text("agent_message_chunk", "Va bene, procedo."), { kind: "turnEnd", stopReason: "end_turn" }]));
        later(800, () => setStatus(chatId, "idle"));
      }
      break;
    case "chatcancel":
      push(chatId, [{ kind: "turnEnd", stopReason: "cancelled" }]);
      setStatus(chatId, "idle");
      break;
    case "chatconnectors":
    case "chatconnectorset": {
      // The "+" drawer's connectors of this chat, as the desktop's agent config files say.
      if (msg.t === "chatconnectorset") mockConnectors = mockConnectors.map((c) => (c.id === msg.id ? { ...c, on: !!msg.on } : c));
      later(60, () => void emit("remote://msgs", [{ t: "chatconnectors", chatId: msg.chatId, connectors: mockConnectors }]));
      break;
    }
    case "chatcacheinfo":
      later(80, () => void emit("remote://msgs", [{ t: "chatcacheinfo", chatId: msg.chatId, ttlMs: 3_600_000, lastCallAt: new Date(Date.now() - 70 * 60_000).toISOString() }]));
      break;
    case "agentinsight": {
      const key = msg.chatId ?? msg.ptyId ?? "";
      if (infos.find((i) => i.chatId === key)?.agent === "opencode" || key === "p5") {
        const oc = {
          t: "agentinsight",
          key,
          cli: "opencode",
          context: { used: 31000, window: 128000, model: "openrouter/anthropic/claude-sonnet-4.5" },
          usage: { input: 24000, output: 7000, cacheRead: 90000, cacheWrite: 12000, turns: [4000, 9000, 6000, 12000], cost: 0.73, model: "openrouter/anthropic/claude-sonnet-4.5" },
          tools: {
            mcp: [{ name: "context7", scope: "user", transport: "http", target: "https://mcp.context7.com/mcp" }],
            skills: [],
            memoryChars: 1800,
            memoryFiles: ["C:/Users/massi/Progetti/lab/AGENTS.md"],
          },
        };
        later(80, () => void emit("remote://msgs", [oc]));
        break;
      }
      const reply = {
        t: "agentinsight",
        key,
        cli: "claude",
        context: { used: 152000, window: 200000, model: "claude-opus-4-5-20251101" },
        usage: { input: 42000, output: 18000, cacheRead: 640000, cacheWrite: 90000, turns: [8000, 21000, 14000, 52000, 30000, 12000, 26000], cost: null, model: "claude-opus-4-5-20251101" },
        tools: {
          mcp: [
            { name: "playwright", scope: "user", transport: "stdio", target: "npx @playwright/mcp" },
            { name: "notion", scope: "project", transport: "http", target: "https://mcp.notion.com" },
          ],
          skills: [
            { name: "caveman", scope: "user", estTokens: 900 },
            { name: "flowcode-plugin", scope: "project", estTokens: 1400 },
          ],
          memoryChars: 6400,
          memoryFiles: ["C:/Users/massi/.claude/CLAUDE.md"],
        },
      };
      later(80, () => void emit("remote://msgs", [reply]));
      break;
    }
    case "chatdefault": {
      for (const i of infos) i.defaults = { ...(i.defaults as object | undefined), [String(msg.kind)]: msg.value ?? (msg.kind === "model" ? "opus" : "default") };
      later(80, () => void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]));
      break;
    }
    case "chatmode": {
      const info = infos.find((i) => i.chatId === chatId);
      if (info?.modes && msg.modeId) (info.modes as typeof modes).currentModeId = msg.modeId;
      push(chatId, [update("current_mode_update", { currentModeId: msg.modeId })]);
      break;
    }
    // In the chat's tab: the old one goes behind, the new one (or the background one picked) takes its place under another id.
    case "resume":
    case "newchat": {
      const at = infos.findIndex((i) => i.chatId === msg.inChat);
      if (at >= 0) {
        const [old] = infos.splice(at, 1);
        const behind = (old.background ?? []) as Record<string, unknown>[];
        const back = behind.find((b) => b.sessionId === msg.sessionId);
        const id = String(back?.chatId ?? `c${++newChats + 10}`);
        const { background: _, ...rest } = old;
        const next: Info = { ...rest, chatId: id, agent: msg.cli ?? "claude", sessionId: msg.sessionId ?? `s-${id}`, label: "flowcode", status: String(back?.status ?? "idle") };
        next.background = [...behind.filter((b) => b !== back), { chatId: old.chatId, sessionId: old.sessionId, label: old.label, agent: old.agent, cwd: old.cwd, status: old.status }];
        if (!logs.has(id)) logs.set(id, []);
        later(200, () => void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]));
        later(1500, () => {
          infos.splice(at, 0, next);
          void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]);
        });
        break;
      }
      if (msg.t === "resume") break;
      const id = `c${++newChats + 10}`;
      // Starts "starting", like a real agent, so a message queued by the phone waits for it.
      infos.push({ chatId: id, tabId: `t${id}`, window: WINDOW, label: "Nuova chat", agent: msg.cli ?? "claude", cwd: msg.cwd ?? "C:/Users/massi", status: "starting" });
      logs.set(id, []);
      later(200, () => void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]));
      later(1500, () => setStatus(id, "idle"));
      break;
    }
    case "chatrename": {
      const info = infos.find((i) => i.chatId === chatId);
      if (info && msg.label) info.label = msg.label;
      void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]);
      break;
    }
    case "chatclear": {
      // As on the desktop: the chat stays a moment, leaves the list while the new agent starts, and comes back under a new id.
      const at = infos.findIndex((i) => i.chatId === chatId);
      if (at < 0) break;
      const [old] = infos.splice(at, 1);
      later(300, () => void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]));
      later(4000, () => {
        const id = `c${++newChats + 10}`;
        infos.splice(at, 0, { ...old, chatId: id, status: "idle" });
        logs.set(id, []);
        void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]);
      });
      break;
    }
    case "chatclosetab": {
      const at = infos.findIndex((i) => i.chatId === chatId);
      if (at >= 0) infos.splice(at, 1);
      void emit("remote://msgs", [{ t: "chats", chats: [...infos] }]);
      break;
    }
  }
}
