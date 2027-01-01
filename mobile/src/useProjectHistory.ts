import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AGENT_CLIS, type AgentCli } from "../../shared/agentRegistry";
import { buildHistoryRows, type HistoryEntries, type HistoryRow, type OpenSession } from "../../src/agents/historyRows";
import { historyRequest } from "./gitRemote";
import { t } from "./i18n";
import { useRemoteSelector } from "./remote";

const POLL_MS = 15_000;
const CLI_LABEL: Record<string, string> = { claude: "Claude", codex: "Codex", vibe: "Vibe", gemini: "Gemini", opencode: "OpenCode", cline: "Cline" };
const isAgentCli = (cli: string | undefined): cli is AgentCli => !!cli && (AGENT_CLIS as readonly string[]).includes(cli);
const statusOf = (s: string | undefined): "busy" | "waiting" | "idle" | undefined => (s === "busy" || s === "waiting" ? s : s === "exited" ? undefined : "idle");

/** Short "5m" / "3h" / "2d" age of a time in ms; "now" under a minute. */
export function ageOf(at: number): string {
  if (at <= 0) return "";
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 60) return t("whHistNow");
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

const EMPTY: HistoryEntries = { claude: [], codex: [], vibe: [], opencode: [], cline: [] };

/** What a history row is called: its title, else the agent and the start of the session's id. */
export const historyTitle = (row: HistoryRow) => row.title || `${CLI_LABEL[row.cli] ?? row.cli} · ${row.sessionId.slice(0, 8)}`;

/** The sessions of the project at `cwd`, read again every few seconds while `visible`: saved ones from the desktop plus those open in a tab, shown or
 * in its background. A row's `tabId` is `c:` + chat id, `p:` + pty id, or `b:` + the id of a background chat. */
export function useProjectHistory(cwd: string | null, visible: boolean) {
  const chats = useRemoteSelector((r) => r.chats);
  const tabs = useRemoteSelector((r) => r.tabs);
  const [data, setData] = useState<{ cwd: string; roots: string[]; titles: Record<string, string>; entries: HistoryEntries } | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [, tick] = useState(0);
  const seq = useRef(0);

  const load = useCallback(() => {
    if (!cwd) return;
    const id = ++seq.current;
    setLoading(true);
    historyRequest(cwd)
      .then((r) => {
        if (id !== seq.current) return;
        setError(false);
        setData({
          cwd,
          roots: r.roots.length > 0 ? r.roots : [cwd],
          titles: r.titles ?? {},
          entries: {
            claude: r.claude as HistoryEntries["claude"],
            codex: r.codex as HistoryEntries["codex"],
            vibe: r.vibe as HistoryEntries["vibe"],
            opencode: r.opencode as HistoryEntries["opencode"],
            cline: (r.cline ?? []) as HistoryEntries["cline"],
          },
        });
      })
      // The last result stays on screen; the error only shows when there is none.
      .catch(() => id === seq.current && setError(true))
      .finally(() => id === seq.current && setLoading(false));
  }, [cwd]);

  useEffect(() => {
    if (!visible || !cwd) return;
    load();
    const timer = setInterval(() => {
      if (document.hidden) return;
      load();
      tick((n) => n + 1);
    }, POLL_MS);
    return () => {
      clearInterval(timer);
      seq.current++;
    };
  }, [visible, cwd, load]);

  // Another folder: nothing of the previous one stays.
  const mine = data && data.cwd === cwd ? data : null;

  const rows = useMemo(() => {
    if (!cwd) return [];
    const roots = mine?.roots ?? [cwd];
    const open: OpenSession[] = [];
    for (const c of chats ?? []) {
      if (!isAgentCli(c.agent)) continue;
      open.push({ cli: c.agent, sessionId: c.sessionId ?? "", title: c.label, cwd: c.cwd, wslDistro: null, profile: c.profile ?? null, tabId: `c:${c.chatId}`, status: statusOf(c.status), at: null });
      for (const b of c.background ?? []) {
        if (isAgentCli(b.agent)) open.push({ cli: b.agent, sessionId: b.sessionId, title: b.label, cwd: b.cwd, wslDistro: null, profile: b.profile ?? null, tabId: `b:${b.chatId}`, status: statusOf(b.status), at: null });
      }
    }
    // A terminal agent's session id, when the desktop knows it (older desktops: none, listed as its own row).
    for (const x of tabs ?? []) {
      if (!isAgentCli(x.cli)) continue;
      open.push({ cli: x.cli, sessionId: x.sessionId ?? "", title: x.label, cwd: x.cwd, wslDistro: null, profile: x.profile ?? null, tabId: `p:${x.ptyId}`, status: statusOf(x.status), at: null });
    }
    const titles = mine?.titles ?? {};
    return buildHistoryRows({ entries: mine?.entries ?? EMPTY, roots, open }).map((row) => (titles[row.key] ? { ...row, title: titles[row.key] } : row));
  }, [mine, cwd, chats, tabs]);

  return { rows, loaded: !!mine, error, loading, load };
}
