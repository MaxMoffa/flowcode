import { useEffect, useRef, useState } from "react";
import { filterRows, groupByDay, type HistoryRow } from "../../src/agents/historyRows";
import { newChatInTab, resumeInChat } from "./chats";
import { resumeSession } from "./gitRemote";
import { t, speechLocale } from "./i18n";
import { AgentLogo, PlusIcon, RefreshIcon } from "./icons";
import { send, showToast, useRemoteSelector, useSupports } from "./remote";
import { ageOf, historyTitle, useProjectHistory } from "./useProjectHistory";
import "./wide-history.css";

/** The phone's History tab of the wide sidebar: the sessions of the project at `cwd`, saved ones from the desktop plus those open in a chat or terminal tab. */
export function WideHistory({ cwd, cli, profile, currentSessionId, view, visible, onOpenChat, onOpenPty }: {
  cwd: string | null;
  cli: string;
  profile?: string | null;
  currentSessionId?: string | null;
  /** The kind of tab the list is shown for: a saved session picked here opens the same way. */
  view?: "chat" | "terminal";
  visible: boolean;
  onOpenChat: (chatId: string) => void;
  onOpenPty: (ptyId: string) => void;
}) {
  const chats = useRemoteSelector((r) => r.chats);
  const tabs = useRemoteSelector((r) => r.tabs);
  const [query, setQuery] = useState("");
  const { rows, loaded, error, loading, load } = useProjectHistory(cwd, visible);
  const canInTab = useSupports("chatInTab");
  // The chat in front: what is picked here shows in its tab.
  const here = canInTab && view === "chat" && currentSessionId ? chats?.find((c) => c.sessionId === currentSessionId) : undefined;

  const shown = filterRows(rows, query, historyTitle);
  const groups = groupByDay(shown, (day) =>
    day === "open" ? t("whHistOpenGroup") : day === "today" ? t("whHistToday") : day === "yesterday" ? t("whHistYesterday") : new Date(day).toLocaleDateString(speechLocale(), { day: "numeric", month: "long" }),
  );

  // A session resumed from here opens here too, once the desktop lists the tab it went to (by its session id).
  const awaited = useRef<{ sessionId: string; until: number } | null>(null);
  useEffect(() => {
    const want = awaited.current;
    if (!want) return;
    if (Date.now() > want.until) {
      awaited.current = null;
      return;
    }
    const chat = (chats ?? []).find((c) => c.sessionId === want.sessionId);
    const pty = chat ? undefined : (tabs ?? []).find((x) => x.sessionId === want.sessionId);
    if (!chat && !pty) return;
    awaited.current = null;
    if (chat) onOpenChat(chat.chatId);
    else if (pty) onOpenPty(pty.ptyId);
  }, [chats, tabs, onOpenChat, onOpenPty]);

  const openRow = (row: HistoryRow) => {
    if (row.tabId?.startsWith("c:")) return onOpenChat(row.tabId.slice(2));
    if (row.tabId?.startsWith("p:")) return onOpenPty(row.tabId.slice(2));
    if (here && row.sessionId) return resumeInChat(here.chatId, row, historyTitle(row));
    if (row.sessionId) awaited.current = { sessionId: row.sessionId, until: Date.now() + 30_000 };
    resumeSession({ cwd: row.cwd, sessionId: row.sessionId, cli: row.cli, wslDistro: row.wslDistro, profile: row.profile, view });
    showToast(t("whHistResuming"));
  };
  const newSession = () => {
    if (!cwd) return;
    if (here && here.agent === cli) return newChatInTab(here, here.status === "busy" || here.status === "waiting");
    send({ t: "newchat", cli, cwd, ...(profile != null ? { profile } : {}) });
  };

  const empty = !cwd ? t("whHistNoFolder") : error && !loaded ? t("whHistError") : query.trim() ? t("whHistNoMatch") : t("whHistEmpty");

  return (
    <div className="whh">
      <div className="whh-bar">
        <label className="whh-search">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <circle cx="7" cy="7" r="4.2" />
            <path d="M10.2 10.2l3.3 3.3" />
          </svg>
          <input type="text" value={query} placeholder={t("whHistSearch")} aria-label={t("whHistSearch")} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <button type="button" className={"whh-refresh" + (loading ? " is-loading" : "")} aria-label={t("whHistRefresh")} title={t("whHistRefresh")} disabled={!cwd} onClick={load}>
          <RefreshIcon />
        </button>
      </div>
      <div className="whh-list">
        {groups.length === 0 && <div className={"whh-empty" + (error && !loaded ? " is-error" : "")}>{empty}</div>}
        {groups.map((group) => (
          <section key={group.label}>
            <div className="whh-group">{group.label}</div>
            {group.rows.map((row) => {
              const current = !!row.sessionId && row.sessionId === currentSessionId;
              const age = ageOf(row.at);
              const live = row.status && row.status !== "idle" ? (row.status === "busy" ? t("whHistBusy") : t("whHistWaiting")) : "";
              return (
                <button key={row.key} type="button" className={"whh-row" + (current ? " is-current" : "")} aria-current={current ? "true" : undefined} title={`${historyTitle(row)}\n${row.cwd}`} onClick={() => openRow(row)}>
                  <span className="whh-icon"><AgentLogo cli={row.cli} size={18} /></span>
                  <span className="whh-body">
                    <span className="whh-title">{historyTitle(row)}</span>
                    <span className="whh-meta">
                      {age}
                      {row.tabId && <>{age ? " · " : ""}{t("whHistOpen")}</>}
                      {live && <span className={`whh-status whh-status--${row.status}`}>{` · ${live}`}</span>}
                    </span>
                  </span>
                  {row.tabId && <span className={`whh-dot whh-dot--${row.status ?? "idle"}`} aria-hidden="true" />}
                </button>
              );
            })}
          </section>
        ))}
      </div>
      <div className="whh-footer">
        <button type="button" className="whh-new" disabled={!cwd} onClick={newSession}>
          <PlusIcon />
          {t("whHistNew")}
        </button>
      </div>
    </div>
  );
}
