import { useEffect, useState } from "react";
import type { ChatInfo } from "../../shared/remote-types";
import { filterRows, groupByDay, type HistoryRow } from "../../src/agents/historyRows";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { newChatInTab, resumeInChat } from "./chats";
import { agentName } from "./common";
import { historyDelete } from "./gitRemote";
import { tapFeedback } from "./haptics";
import { speechLocale, t } from "./i18n";
import { AgentLogo, DotsIcon, PlusIcon } from "./icons";
import { send, showToast, useSupports } from "./remote";
import { ageOf, historyTitle, useProjectHistory } from "./useProjectHistory";
import "./chat-history-sheet.css";

interface Props {
  open: boolean;
  onClose: () => void;
  info: ChatInfo;
  folder: string;
  /** Nothing was said in the chat yet: it already is the new one. */
  fresh: boolean;
  working: boolean;
  onOpenChat: (chatId: string) => void;
  onOpenPty?: (ptyId: string) => void;
}

/** The chats of the project, from the clock button of a chat: the one picked shows in this chat's tab. */
export function ChatHistorySheet(props: Props) {
  const { open, onClose, info, folder } = props;
  useEscape(open, onClose);
  useBackHandler(open, onClose);
  return (
    <AdaptiveSheet open={open} onClose={onClose} variant="drawer" side="right" portal label={t("chatsOpen")} panelClass="chs">
      <div className="tm-grabber" />
      {open && <Content key={info.chatId} {...props} folder={folder} />}
    </AdaptiveSheet>
  );
}

function Content({ onClose, info, folder, fresh, working, onOpenChat, onOpenPty }: Props) {
  const { rows: all, loaded, error, load } = useProjectHistory(info.projectCwd ?? info.cwd, true);
  const canDelete = useSupports("historyDelete");
  const [query, setQuery] = useState("");
  /** The row whose actions show, and whether its name is being edited. */
  const [acting, setActing] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  /** Names and deletions not yet in the desktop's list. */
  const [names, setNames] = useState<Record<string, string>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setEditing(false), [acting]);

  const rows = all.filter((row) => !gone.has(row.key)).map((row) => (names[row.key] ? { ...row, title: names[row.key] } : row));
  const isHere = (row: HistoryRow) => row.tabId === `c:${info.chatId}`;
  const groups = groupByDay(filterRows(rows, query, historyTitle), (day) =>
    day === "open" ? t("chatsActive") : day === "today" ? t("whHistToday") : day === "yesterday" ? t("whHistYesterday") : new Date(day).toLocaleDateString(speechLocale(), { day: "numeric", month: "long" }),
  );

  const pick = (row: HistoryRow) => {
    tapFeedback();
    onClose();
    if (isHere(row)) return;
    // Shown in another tab: two agents never share a session, so that tab opens.
    if (row.tabId?.startsWith("c:")) return onOpenChat(row.tabId.slice(2));
    if (row.tabId?.startsWith("p:")) return onOpenPty?.(row.tabId.slice(2));
    if (row.sessionId) resumeInChat(info.chatId, row, historyTitle(row));
  };
  const rename = (row: HistoryRow, value: string) => {
    setActing(null);
    const title = value.trim();
    if (!title || title === historyTitle(row)) return;
    setNames((n) => ({ ...n, [row.key]: title }));
    send({ t: "historyrename", cli: row.cli, sessionId: row.sessionId, title });
  };
  const remove = (row: HistoryRow) => {
    if (!window.confirm(t("chatsDeleteConfirm", { name: historyTitle(row) }))) return;
    setActing(null);
    setGone((g) => new Set(g).add(row.key));
    const failed = () => {
      setGone((g) => new Set([...g].filter((k) => k !== row.key)));
      showToast(t("chatsDeleteFailed"));
    };
    historyDelete([{ cli: row.cli, sessionId: row.sessionId, profile: row.profile, wslDistro: row.wslDistro }]).then((r) => (r.failed.length > 0 ? failed() : load()), failed);
  };

  const stateOf = (row: HistoryRow) =>
    isHere(row) ? t("chatsHere") : row.status === "busy" ? t("whHistBusy") : row.status === "waiting" ? t("whHistWaiting") : row.tabId?.startsWith("b:") ? t("chatsBehind") : row.tabId ? t("whHistOpen") : "";

  return (
    <>
      <header className="chs-head">
        <div>
          <h2>{t("chatsTitle")}</h2>
          <p>{loaded ? t("chatsCount", { folder, n: rows.length }) : folder}</p>
        </div>
        <button
          type="button"
          className="chs-new"
          onClick={() => {
            tapFeedback();
            onClose();
            if (!fresh) newChatInTab(info, working);
          }}
        >
          <PlusIcon />
          {t("chatsNew")}
        </button>
      </header>
      <input className="chs-search" type="search" value={query} placeholder={t("chatsSearch")} aria-label={t("chatsSearch")} onChange={(e) => setQuery(e.target.value)} />
      <div className="chs-list">
        {groups.length === 0 && (loaded || error) && <p className={"chs-empty" + (error && !loaded ? " is-error" : "")}>{error && !loaded ? t("whHistError") : query.trim() ? t("whHistNoMatch") : t("whHistEmpty")}</p>}
        {groups.map((group) => (
          <section key={group.label}>
            <h3>{group.label}</h3>
            {group.rows.map((row) => {
              const title = historyTitle(row);
              const state = stateOf(row);
              return (
                <div key={row.key} className={"chs-item" + (isHere(row) ? " is-here" : "")}>
                  <div className="chs-row">
                    {acting === row.key && editing ? (
                      <input className="chs-name" defaultValue={title} autoFocus maxLength={128} enterKeyHint="done" aria-label={t("chatsName")} onFocus={(e) => e.currentTarget.select()} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} onBlur={(e) => rename(row, e.currentTarget.value)} />
                    ) : (
                      <button type="button" className="chs-pick" aria-current={isHere(row) ? "true" : undefined} onClick={() => pick(row)}>
                        <span className="chs-logo">
                          <AgentLogo cli={row.cli} size={19} />
                        </span>
                        <span className="chs-text">
                          <b>{title}</b>
                          <small>
                            {[agentName(row.cli), ageOf(row.at)].filter(Boolean).join(" · ")}
                            {state && <span className={row.status && !isHere(row) ? `is-${row.status}` : undefined}> · {state}</span>}
                          </small>
                        </span>
                      </button>
                    )}
                    {row.sessionId && (
                      <button type="button" className="chs-more" aria-label={t("chatsActions", { name: title })} aria-expanded={acting === row.key} onClick={() => setActing(acting === row.key ? null : row.key)}>
                        <DotsIcon />
                      </button>
                    )}
                  </div>
                  {acting === row.key && !editing && (
                    <div className="chs-acts">
                      <button type="button" onClick={() => setEditing(true)}>
                        {t("rename")}
                      </button>
                      {canDelete && !row.tabId && (
                        <button type="button" className="is-danger" onClick={() => remove(row)}>
                          {t("chatsDelete")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </>
  );
}
