import { invoke } from "@tauri-apps/api/core";
import { formatTokens } from "../../shared/format";
import type { ProviderAuthState } from "../../shared/providerAuth";
import { getConfiguredShell } from "../terminal/TerminalSettingsContext";
import { killPty, spawnPty, writePty } from "../terminal/ptyClient";
import pkg from "../../package.json";
import { currentLanguage, t } from "../i18n";
import { withCodexLaunchFlags } from "./codexLaunch";
import { unrecorded } from "../terminal/shellDialect";
import {
  CODEX_COLS,
  CODEX_ROWS,
  CodexStatusError,
  codexDiagnostic,
  driveCodexStatus,
  mayProbeCodexStatus,
  parseCodexLimits,
  screenTextOf,
  unrecognizedCodexLimitLines,
} from "./codexStatus";

export interface UsageMetric {
  /** What the row is - its label is translated at render time (see
   * `metricText`), so a cached result follows a language change. `other`
   * keeps the CLI's own wording in `label`. */
  kind:
    | "session"
    | "week"
    | "month"
    | "other"
    | "unavailable"
    | "loggedOut"
    | "reauth"
    | "spend"
    | "noApiKey"
    | "billing"
    | "unpriced"
    | "budget"
    | "offline"
    | "unrecognized";
  label?: string;
  /** unrecognized: how many limit rows the parser couldn't read. */
  count?: number;
  /** When the window resets, as the CLI worded it. */
  resets?: string;
  /** loggedOut / reauth / noApiKey: the command that signs in. */
  command?: string;
  /** spend: the period summed up, and what was spent in it - cost in USD
   * (omitted when everything was free: the tokens are the figure then).
   * budget: `cost` spent of `limit`, in USD. */
  period?: "today" | "week" | "month";
  cost?: number;
  tokens?: number;
  sessions?: number;
  limit?: number;
  /** 0-1 fill level for a bar/ring - omitted (never guessed) when the CLI
   * doesn't expose a number for this metric outside an interactive session. */
  percent?: number;
}

export interface UsageInfo {
  fetchedAt: number;
  ok: boolean;
  metrics: UsageMetric[];
  /** The account under the provider's name, when the profile list doesn't know it (OpenCode's Console workspace). */
  account?: string;
  /** A web page with the provider's own usage report. */
  usageUrl?: string;
  /** When `ok` is false, or a warning row needs it: what went wrong, as plain
   * text for the popover's "copy debug info" button - never rendered in the
   * popover itself. */
  debug?: string;
  /** Result reused while offline; `fetchedAt` stays the time of the last real read. */
  offline?: boolean;
}

/** "$0.42" - cents for anything under $100, "<$0.01" for a spend too small
 * to show as cents but not nothing. */
function formatCost(usd: number): string {
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return `$${usd.toFixed(usd >= 100 ? 0 : 2)}`;
}

/** "1.2M" / "850K" / "920" tokens. */
export { formatTokens };

/** Claude splits a window per model ("Current week (all models)" next to
 * "Current week (Fable)"): keep that scope on the translated label, or the
 * two rows read the same. */
function withScope(base: string, raw?: string): string {
  const scope = raw?.match(/\(([^)]+)\)\s*$/)?.[1].trim();
  if (!scope) return base;
  return `${base} (${/^all models$/i.test(scope) ? t("usage.allModels") : scope})`;
}

/** Label, detail line and right-hand value of a metric, in the current
 * language - `value` is a figure that isn't a percentage (a spend, a model
 * name); a percentage is drawn from `percent` directly. */
export function metricText(m: UsageMetric): { label: string; detail?: string; value?: string } {
  switch (m.kind) {
    case "unavailable":
      return { label: t("usage.unavailable") };
    case "offline":
      return { label: t("usage.offline"), detail: t("usage.offlineNoData") };
    case "loggedOut":
      return { label: t("usage.notLinked"), detail: t("usage.loginHint", { command: m.command ?? "" }) };
    case "reauth":
      return { label: t("usage.reauth"), detail: t("usage.reauthHint") };
    case "noApiKey":
      return { label: t("usage.noApiKey"), detail: t("usage.apiKeyHint", { command: m.command ?? "" }) };
    case "spend":
      // Free models: the tokens are the figure, the sessions the detail.
      if (m.cost === undefined) {
        return {
          label: t(`usage.spend.${m.period ?? "today"}`),
          value: t("usage.spend.tokens", { tokens: formatTokens(m.tokens ?? 0) }),
          detail: t("usage.spend.sessions", { sessions: String(m.sessions ?? 0) }),
        };
      }
      return {
        label: t(`usage.spend.${m.period ?? "today"}`),
        value: formatCost(m.cost),
        detail: t("usage.spend.detail", { tokens: formatTokens(m.tokens ?? 0), sessions: String(m.sessions ?? 0) }),
      };
    case "budget":
      return {
        label: t("usage.budget"),
        detail: [t("usage.budget.detail", { spent: formatCost(m.cost ?? 0), limit: formatCost(m.limit ?? 0) }), m.resets && t("usage.resets", { when: m.resets })]
          .filter(Boolean)
          .join(" · "),
      };
    case "billing":
      return { label: t("usage.billing.api"), detail: t("usage.billing.estimate") };
    case "unpriced":
      return { label: t("usage.unpriced"), detail: m.label };
    case "unrecognized":
      return { label: t("usage.unrecognized"), detail: t("usage.unrecognizedHint", { count: String(m.count ?? 0) }) };
    case "session":
    case "week":
    case "month": {
      return {
        label: withScope(t(`usage.${m.kind}` as const), m.label),
        detail: m.resets ? t("usage.resets", { when: m.resets }) : undefined,
      };
    }
    default:
      return { label: m.label ?? "", detail: m.resets ? t("usage.resets", { when: m.resets }) : undefined };
  }
}

/** The toolbar mini-bar: always the rolling 5-hour session window, the
 * limit that moves while you work; else the first metric with a percent.
 * The popover still lists every metric. */
export function usageBarMetric(metrics: UsageMetric[] = []): UsageMetric | undefined {
  const gauge = (m: UsageMetric) => m.percent !== undefined && Number.isFinite(m.percent);
  return metrics.find((m) => m.kind === "session" && gauge(m)) ?? metrics.find(gauge);
}

/** The plain-text report behind the popover's "copy debug info" button. */
function debugText(cli: string, sections: Record<string, string | undefined>): string {
  const lines = [
    `Flowcode v${pkg.version} · ${globalThis.navigator?.userAgent ?? "unknown"}`,
    `${cli} · ${new Date().toISOString()}`,
    ...Object.entries(sections)
      .filter(([, text]) => text?.trim())
      .map(([title, text]) => `\n--- ${title} ---\n${text!.replace(/\s+$/, "")}`),
  ];
  // The report gets pasted into issues: strip the account's email and any
  // API key the CLI printed.
  return lines
    .join("\n")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-<redacted>");
}

/** A failed probe: a plain "Unavailable" in the popover, with every
 * detail (error, raw CLI output) moved into `debug`. */
function unavailable(cli: string, sections: Record<string, string | undefined>): UsageInfo {
  return {
    fetchedAt: Date.now(),
    ok: false,
    metrics: [{ kind: "unavailable" }],
    debug: debugText(cli, sections),
  };
}

/** The CLI is installed but its login has expired: the popover offers to
 * run `command` to sign in again. */
function reauthInfo(command: string, debug: string): UsageInfo {
  return { fetchedAt: Date.now(), ok: false, metrics: [{ kind: "reauth", command }], debug };
}

/** `profile`: an account profile id (src/profiles), the default account when
 * omitted. */
type UsageFetcher = (profile?: string) => Promise<UsageInfo>;

/** Codex CLI's numeric rate-limit data only exists behind the interactive
 * TUI's `/status` slash command - `codex exec` doesn't expose it (a slash
 * command passed to `exec` goes to the model as literal prompt text, not to
 * the client-side status view), and there's no plain flag for it. So this
 * drives a throwaway, invisible `codex` session just long enough to run
 * `/status` and read the rendered screen back, using `@xterm/headless`
 * (no DOM) to parse the pty stream exactly like a visible terminal tab
 * would. Killed the moment the numbers are read - never left running. */
async function readCodexStatusScreen(profile?: string): Promise<string> {
  // A little scrollback, not none: the `/status` box is tall, and in a session
  // that already printed something (shell banner, codex tips) its first rows
  // can scroll above the viewport - buffer.active spans the scrollback too,
  // so screenTextOf still sees them.
  // Loaded here, not at startup: only this reader needs it (~180 KB).
  const { Terminal: HeadlessTerminal } = await import("@xterm/headless");
  const term = new HeadlessTerminal({ cols: CODEX_COLS, rows: CODEX_ROWS, scrollback: 200, allowProposedApi: true });
  let id: string | null = null;
  let done = false;
  // Same wiring as a visible tab (Terminal.tsx): the shell's own startup
  // queries (cmd.exe's first output is a DSR `ESC[6n`) must be answered or
  // the session stalls. Replies produced before the id is known are queued.
  const pendingReplies: string[] = [];
  term.onData((data) => {
    if (id) writePty(id, data);
    else pendingReplies.push(data);
  });
  try {
    id = await spawnPty({
      cols: CODEX_COLS,
      rows: CODEX_ROWS,
      shell: getConfiguredShell(),
      profile,
      // Background poll: whatever codex shows, nothing may open the user's browser.
      noBrowser: true,
      onOutput: (data) => {
        if (!done) term.write(data);
      },
    });
    const ptyId = id;
    for (const data of pendingReplies.splice(0)) writePty(ptyId, data);

    // No update check: codex's "Update available · 1. Update now ..." prompt
    // would sit in front of the composer this probe waits for. The user
    // still gets it in their own sessions, where it can be answered.
    // Typed with a leading space so it stays out of the shell's history.
    const launch = unrecorded(await withCodexLaunchFlags("codex -c check_for_update_on_startup=false"));
    return await driveCodexStatus(
      {
        write: (data) => writePty(ptyId, data),
        screen: () => screenTextOf(term),
      },
      launch,
    );
  } finally {
    done = true;
    if (id) killPty(id);
    term.dispose();
  }
}

function errorSections(e: unknown): Record<string, string | undefined> {
  return {
    Error: e instanceof Error ? e.message : String(e),
    Screen: e instanceof CodexStatusError ? e.screen.trim() : undefined,
  };
}

async function fetchCodexUsage(profile?: string): Promise<UsageInfo> {
  // On an API key there's no plan limit for `/status` to show - and no
  // reason to start a hidden Codex session: the spend is read off disk.
  const mode = await billingMode("codex", profile);
  if (mode === "api") return fetchCliSpend("codex", "Codex CLI", profile);
  // Signed out (or unreadable): never start the interactive TUI from a poll - its
  // sign-in screen can open the browser. Only an explicit sign-in does that.
  if (!mayProbeCodexStatus(mode)) {
    return { fetchedAt: Date.now(), ok: false, metrics: [{ kind: "loggedOut", command: "codex login" }] };
  }
  let screen: string;
  try {
    screen = await readCodexStatusScreen(profile);
  } catch (e) {
    const loggedOut = /sign.?in|log.?in/i.test(String(e));
    if (loggedOut) {
      return {
        fetchedAt: Date.now(),
        ok: false,
        metrics: [{ kind: "loggedOut", command: "codex login" }],
      };
    }
    // A cold ConPTY session on Windows occasionally comes up with its
    // output stalled for several seconds (a real OS-level quirk, not
    // something retrying the same session can fix - see warmup_conpty in
    // pty.rs) - a session that never got anywhere near a real codex prompt
    // is worth one fresh attempt (a brand new pty, not just resending
    // keystrokes into the stuck one) before actually giving up. A genuine
    // "please log in" is a real signal, not a fluke - no point retrying
    // that.
    try {
      screen = await readCodexStatusScreen(profile);
    } catch (e2) {
      return unavailable("Codex CLI", {
        "First attempt": errorSections(e).Error,
        ...errorSections(e2),
      });
    }
  }

  const metrics: UsageMetric[] = parseCodexLimits(screen).map((limit) => ({
    kind: limit.kind,
    label: limit.label,
    percent: limit.percent,
    resets: limit.resets,
  }));

  if (metrics.length === 0) {
    // The whole screen goes into the debug info, so a format change in a
    // future Codex version (a relabeled row, different wording around the
    // percentage) is diagnosable instead of an opaque "no data".
    const sections = {
      Error: "No usage row recognized in /status.",
      Diagnostics: codexDiagnostic(screen),
      Screen: screen.trim(),
    };
    // An expired token leaves a /status screen asking to sign in again
    // instead of the limit rows.
    if (/sign.?in|log.?in|re-?auth|expired|unauthori[sz]ed/i.test(screen)) {
      return reauthInfo("codex login", debugText("Codex CLI", sections));
    }
    return unavailable("Codex CLI", sections);
  }
  const unrecognized = unrecognizedCodexLimitLines(screen);
  if (unrecognized.length === 0) return { fetchedAt: Date.now(), ok: true, metrics };
  return {
    fetchedAt: Date.now(),
    ok: true,
    metrics: [...metrics, { kind: "unrecognized", count: unrecognized.length }],
    debug: debugText("Codex CLI", { Warning: `${unrecognized.length} usage row(s) not recognized.`, Lines: unrecognized.join("\n"), Screen: screen.trim() }),
  };
}

/** Matches a line like "Current session: 52% used · resets Sep 19, 12am
 * (Europe/Rome)" from `claude -p "/usage"`'s plain-text output - "/usage" is
 * a client-side slash command (no model call, no cost), the same one
 * available inside an interactive session, just run through -p to get its
 * text back instead of rendering it in a TUI. */
const USAGE_LINE_RE = /^(.+?):\s*(\d+)%\s*used(?:\s*·\s*(.*?))?\s*$/;

function claudeUsageKind(raw: string): UsageMetric["kind"] {
  if (/session/i.test(raw)) return "session";
  if (/week/i.test(raw)) return "week";
  return "other";
}

/** The limit rows of `claude -p "/usage"`'s output, "Current session" first
 * (it's the one that moves while you work). After the percentage come
 * " · "-separated fields: older CLIs print only "resets ...", 2.1.346+ adds
 * an elapsed-time one in between ("1h 5m of 5h", "day 7 of 7") - so the
 * reset time is looked up among them, not expected right after "used". */
export function parseClaudeUsage(out: string): UsageMetric[] {
  return out
    .split("\n")
    .map((line) => line.match(USAGE_LINE_RE))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(([, rawLabel, pct, rest]): UsageMetric => {
      const resets = (rest ?? "")
        .split("·")
        .map((field) => field.trim().match(/^resets\s+(.+)$/i)?.[1])
        .find((value) => value !== undefined);
      return {
        kind: claudeUsageKind(rawLabel),
        label: rawLabel.trim(),
        percent: Number(pct) / 100,
        resets: resets?.trim(),
      };
    })
    .sort((a, b) => Number(b.kind === "session") - Number(a.kind === "session"));
}

/** Lines of `claude -p "/usage"` that look like a limit row ("NN% used")
 * but that `parseClaudeUsage` can't read - a format change in a newer
 * Claude Code, surfaced instead of silently dropped. */
export function unrecognizedClaudeLines(out: string): string[] {
  return out.split("\n").map((l) => l.trim()).filter((l) => /\d{1,3}\s*%\s*used/i.test(l) && !USAGE_LINE_RE.test(l));
}

async function fetchClaudeUsage(profile?: string): Promise<UsageInfo> {
  const mode = await billingMode("claude", profile);
  if (mode === "api") return fetchCliSpend("claude", "Claude Code", profile);
  let out: string;
  try {
    // Dedicated command (not the generic `run_plugin_command`): it
    // tracks this probe's real pid on the Rust side so `list_claude_agents`
    // can exclude it - see `run_claude_usage_probe` in src-tauri/src/agents.rs.
    out = await invoke<string>("run_claude_usage_probe", { profile: profile ?? null });
  } catch (e) {
    const message = String(e);
    if (/not.{0,3}logged.?in|unauthoriz|\/login\b|auth(?:entication)? (?:failed|required|error)/i.test(message)) {
      return {
        fetchedAt: Date.now(),
        ok: false,
        metrics: [{ kind: "loggedOut", command: "claude auth login" }],
      };
    }
    return unavailable("Claude Code", { Error: message });
  }

  // (The shortcut-bar mini bar picks by pressure, not by order - see
  // PluginUsageButton.)
  const metrics = parseClaudeUsage(out);

  if (metrics.length === 0) {
    const sections = {
      Error: "No usage row recognized in the output of claude -p /usage.",
      Output: out,
    };
    // With an expired login `/usage` still succeeds but only prints the
    // local-sessions breakdown, no limit rows - that's an account problem,
    // not a format change worth reporting.
    if (/subscription|contributing to your limits/i.test(out)) {
      return reauthInfo("claude auth login", debugText("Claude Code", sections));
    }
    // Not signed in to a plan as far as `claude auth status` tells (e.g. an
    // account left in .claude.json by the desktop app, without CLI
    // credentials): `/usage` then prints only the per-session cost summary
    // ("Total cost:", "Estimated cost:" since 2.1.346).
    if (mode !== "subscription" && /(?:total|estimated) cost:/i.test(out)) {
      return {
        fetchedAt: Date.now(),
        ok: false,
        metrics: [{ kind: "loggedOut", command: "claude auth login" }],
      };
    }
    return unavailable("Claude Code", sections);
  }
  const unrecognized = unrecognizedClaudeLines(out);
  if (unrecognized.length === 0) return { fetchedAt: Date.now(), ok: true, metrics };
  return {
    fetchedAt: Date.now(),
    ok: true,
    metrics: [...metrics, { kind: "unrecognized", count: unrecognized.length }],
    debug: debugText("Claude Code", { Warning: `${unrecognized.length} usage row(s) not recognized.`, Lines: unrecognized.join("\n"), Output: out }),
  };
}

/** How a CLI is paid for - see `cli_billing_mode` in src-tauri/src/plugins.rs.
 * Asked on every refresh, not remembered: switching a CLI from a plan to an
 * API key (or back) shows in the popup on its next refresh. */
type BillingMode = "subscription" | "api" | "unknown";

async function billingMode(cli: "claude" | "codex", profile?: string): Promise<BillingMode> {
  try {
    return await invoke<BillingMode>("cli_billing_mode", { cli, profile: profile ?? null });
  } catch {
    return "unknown";
  }
}

/** One period of spend, as the backend sums it (src-tauri/src/spend.rs). */
interface Spend {
  cost: number;
  tokens: number;
  sessions: number;
}

/** What `cli_spend` (src-tauri/src/spend.rs) answers. */
interface CliSpend {
  today: Spend;
  week: Spend;
  month: Spend;
  unpricedModels: string[];
}

/** What `vibe_usage_stats` (src-tauri/src/vibe.rs) answers. */
interface VibeUsage {
  hasApiKey: boolean;
  today: Spend;
  week: Spend;
  month: Spend;
}

/** Today's local midnight (ms) - the backend has no timezone of its own. */
function todayStart(): number {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return midnight.getTime();
}

/** The today / 7 days / 30 days rows of a pay-per-use CLI's popup. */
function spendMetrics(usage: { today: Spend; week: Spend; month: Spend }): UsageMetric[] {
  const row = (period: "today" | "week" | "month", s: Spend): UsageMetric => ({
    kind: "spend",
    period,
    cost: s.cost,
    tokens: s.tokens,
    sessions: s.sessions,
  });
  return [row("today", usage.today), row("week", usage.week), row("month", usage.month)];
}

/** "claude-opus-4-6" / "claude-sonnet-4-5-20250929" -> "Claude Opus 4.6" /
 * "Claude Sonnet 4.5"; "gpt-5.1-codex-max" -> "GPT-5.1-Codex-Max". Anything
 * else is shown as the CLI named it. */
export function modelDisplayName(id: string): string {
  const claude = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  if (claude) {
    const [, family, major, minor] = claude;
    return `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}`;
  }
  if (/^gpt-/i.test(id)) {
    return id
      .split("-")
      .map((part, i) => (i === 0 ? "GPT" : part[0] ? part[0].toUpperCase() + part.slice(1) : part))
      .join("-");
  }
  return id;
}

/** Claude Code or Codex on an API key: billed per token, so - like Mistral
 * Vibe - what it cost instead of a usage limit. Summed from the CLI's own
 * session transcripts on this machine and priced at list prices (see
 * spend.rs), which the popup says: the vendor's console stays the
 * authority for the bill. */
async function fetchCliSpend(cli: "claude" | "codex" | "opencode" | "cline", name: string, profile?: string, withBilling = true): Promise<UsageInfo> {
  let usage: CliSpend;
  try {
    usage = await invoke<CliSpend>("cli_spend", { cli, todayStart: todayStart(), profile: profile ?? null });
  } catch (e) {
    return unavailable(name, { Error: String(e) });
  }
  const metrics: UsageMetric[] = [...(withBilling ? [{ kind: "billing" } as UsageMetric] : []), ...spendMetrics(usage)];
  if (usage.unpricedModels.length > 0) metrics.push({ kind: "unpriced", label: usage.unpricedModels.join(", ") });
  return { fetchedAt: Date.now(), ok: true, metrics };
}

/** Mistral Vibe's spend: billed per token on a Mistral API key, it has no
 * usage limit to show a fill level for - instead what it cost today and over
 * the last 7 / 30 days, summed from the sessions Vibe saved on disk (no
 * process started, no network call). Mistral's own console stays the
 * authority for the bill: a session run on another machine isn't here. */
async function fetchVibeUsage(profile?: string): Promise<UsageInfo> {
  let usage: VibeUsage;
  try {
    usage = await invoke<VibeUsage>("vibe_usage_stats", { todayStart: todayStart(), profile: profile ?? null });
  } catch (e) {
    return unavailable("Mistral Vibe", { Error: String(e) });
  }
  const metrics = spendMetrics(usage);
  if (!usage.hasApiKey) {
    // Browser credentials and API keys are both valid Vibe authentication methods.
    const auth = await invoke<ProviderAuthState>("provider_auth", { request: { op: "status", cli: "vibe", profile: profile ?? null } }).catch(() => null);
    if (!auth?.authenticated) metrics.unshift({ kind: "loggedOut", command: "vibe --setup" });
  }
  return { fetchedAt: Date.now(), ok: true, metrics };
}

/** Gemini exposes no comparable quota here; show its real authentication state instead. */
async function fetchGeminiUsage(profile?: string): Promise<UsageInfo> {
  try {
    const auth = await invoke<ProviderAuthState>("provider_auth", { request: { op: "status", cli: "gemini", profile: profile ?? null } });
    if (!auth.installed) return { fetchedAt: Date.now(), ok: false, metrics: [{ kind: "unavailable" }] };
    return { fetchedAt: Date.now(), ok: auth.authenticated, metrics: auth.authenticated ? [{ kind: "other", label: t("usage.connected") }] : [{ kind: "loggedOut", command: "gemini" }] };
  } catch (error) {
    return unavailable("Gemini CLI", { Error: String(error) });
  }
}

/** A subscription quota from the Rust usage endpoints. */
interface UsageWindow {
  period: "fiveHours" | "week" | "month";
  percentUsed: number;
  resetsAt: string | number | null;
}

interface OpencodeConsole {
  workspace: string | null;
  usageUrl: string | null;
  budgets: { spent: number; limit: number; resetsAt: string | number | null }[];
  windows: UsageWindow[];
}

/** "1 dic, 09:00" in the current language. */
function formatReset(raw: string | number | null): string | undefined {
  if (raw === null) return undefined;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) return undefined;
  return at.toLocaleString(currentLanguage(), { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function quotaMetrics(windows: UsageWindow[], scope?: string): UsageMetric[] {
  return windows.map((window) => ({
    kind: window.period === "fiveHours" ? "session" : window.period,
    label: scope,
    percent: window.percentUsed / 100,
    resets: formatReset(window.resetsAt),
  }));
}

/** Workspace quotas and budgets from Console, plus spend from local sessions. */
async function fetchOpencodeUsage(profile?: string): Promise<UsageInfo> {
  try {
    const auth = await invoke<ProviderAuthState>("provider_auth", { request: { op: "status", cli: "opencode", profile: profile ?? null } });
    if (!auth.installed) return { fetchedAt: Date.now(), ok: false, metrics: [{ kind: "unavailable" }] };
    if (!auth.authenticated) return { fetchedAt: Date.now(), ok: false, metrics: [{ kind: "loggedOut", command: "opencode auth login" }] };
    const [spend, ocConsole] = await Promise.all([
      fetchCliSpend("opencode", "OpenCode", profile, false),
      invoke<OpencodeConsole>("opencode_console", { profile: profile ?? null }).catch(() => null),
    ]);
    const budgets: UsageMetric[] = (ocConsole?.budgets ?? []).filter((b) => b.limit > 0).map((b) => ({
      kind: "budget",
      cost: b.spent,
      limit: b.limit,
      percent: Math.min(1, b.spent / b.limit),
      resets: formatReset(b.resetsAt),
    }));
    const quotas = quotaMetrics(ocConsole?.windows ?? [], "(OpenCode Go)");
    const workspace = {
      account: ocConsole?.workspace ? t("usage.opencodeWorkspace", { name: ocConsole.workspace }) : undefined,
      usageUrl: ocConsole?.usageUrl ?? undefined,
    };
    if (!spend.ok && quotas.length === 0 && budgets.length === 0) return { ...spend, ...workspace };
    const rows = spend.ok ? spend.metrics : [];
    const free = rows.every((m) => m.kind !== "spend" || m.cost === 0);
    const metrics = [...quotas, ...budgets, ...(free ? rows.map((m) => (m.kind === "spend" ? { ...m, cost: undefined } : m)) : rows)];
    return {
      fetchedAt: Date.now(),
      ok: true,
      metrics,
      ...workspace,
    };
  } catch (error) {
    return unavailable("OpenCode", { Error: String(error) });
  }
}

type ClineUsage =
  | { status: "available"; windows: UsageWindow[] }
  | { status: "missingCredentials" | "rejectedCredentials" | "expired" | "noPlan" };

/** ClinePass quotas first, then the spend of local sessions (Cline records its own cost; free models show tokens, not $0). */
async function withClineSpend(info: UsageInfo, profile?: string): Promise<UsageInfo> {
  if (!info.ok) return info;
  const spend = await fetchCliSpend("cline", "Cline", profile, false);
  if (!spend.ok) return info;
  const free = spend.metrics.every((m) => m.kind !== "spend" || m.cost === 0);
  const rows = free ? spend.metrics.map((m) => (m.kind === "spend" ? { ...m, cost: undefined } : m)) : spend.metrics;
  return { ...info, metrics: [...info.metrics, ...rows] };
}

async function fetchClineUsage(profile?: string): Promise<UsageInfo> {
  return withClineSpend(await fetchClineQuota(profile), profile);
}

async function fetchClineQuota(profile?: string): Promise<UsageInfo> {
  const dashboard = { account: "ClinePass", usageUrl: "https://app.cline.bot/dashboard/subscription?personal=true" };
  try {
    const result = await invoke<ClineUsage>("cline_usage", { profile: profile ?? null, shell: getConfiguredShell() });
    const fetchedAt = Date.now();
    switch (result.status) {
      case "missingCredentials":
        return { fetchedAt, ok: false, metrics: [{ kind: "other", label: t("usage.clineSignIn") }], ...dashboard };
      case "rejectedCredentials":
        return { fetchedAt, ok: false, metrics: [{ kind: "other", label: t("usage.clineRejected") }], ...dashboard };
      case "expired":
        return { fetchedAt, ok: false, metrics: [{ kind: "other", label: t("usage.clineExpired") }], ...dashboard };
      case "noPlan":
        return { fetchedAt, ok: true, metrics: [{ kind: "other", label: t("usage.clineNoPlan") }], ...dashboard };
      case "available":
        return { fetchedAt, ok: true, metrics: quotaMetrics(result.windows), ...dashboard };
    }
  } catch (error) {
    return { ...unavailable("ClinePass", { Error: String(error) }), ...dashboard };
  }
}

const FETCHERS: Record<string, UsageFetcher> = {
  "codex-cli": fetchCodexUsage,
  "claude-code": fetchClaudeUsage,
  "mistral-vibe": fetchVibeUsage,
  "gemini-cli": fetchGeminiUsage,
  opencode: fetchOpencodeUsage,
  cline: fetchClineUsage,
};

export function usageFetcherFor(id: string): UsageFetcher | undefined {
  return FETCHERS[id];
}
