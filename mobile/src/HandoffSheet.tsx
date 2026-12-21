import { useEffect, useMemo, useState } from "react";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { agentName } from "./common";
import { handoffChat } from "./chats";
import { t } from "./i18n";
import { AgentLogo, CloseIcon } from "./icons";
import { baseOf, entriesFor, identText, parseRef } from "./profileRef";
import { useRemoteSelector, type ChatInfo, type ProfileEntryWire } from "./remote";
import "./handoff.css";

/** The account of `info` among its profile's entries: `main` unless the profile ref names an extra one of the agent. */
function currentAccount(info: ChatInfo): string {
  const p = parseRef(info.profile);
  return p.cli === info.agent && p.account ? p.account : "main";
}

/** "Continua con…": the agents and accounts of the chat's profile, what the new one gets to know, and the switch. */
export function HandoffSheet({ open, onClose, info, working }: { open: boolean; onClose: () => void; info: ChatInfo; working: boolean }) {
  const profiles = useRemoteSelector((s) => s.profiles);
  const defaults = useRemoteSelector((s) => s.defaultEntries);
  useEscape(open, onClose);
  useBackHandler(open, onClose);
  const here = currentAccount(info);
  const entries = useMemo(() => entriesFor(profiles, defaults, baseOf(info.profile)).filter((e) => e.loggedIn), [profiles, defaults, info.profile]);
  const isCurrent = (e: ProfileEntryWire) => e.cli === info.agent && e.account === here;
  const first = entries.find((e) => !isCurrent(e));
  const [picked, setPicked] = useState<string | null>(null);
  const [mode, setMode] = useState<"summary" | "transcript">("summary");
  useEffect(() => {
    if (open) {
      setPicked(null);
      setMode("summary");
    }
  }, [open]);
  const key = (e: ProfileEntryWire) => `${e.cli}:${e.account}`;
  const target = entries.find((e) => key(e) === picked && !isCurrent(e)) ?? first;
  const sameCli = target?.cli === info.agent;
  const from = agentName(info.agent);
  const to = target ? agentName(target.cli) : "";
  const go = () => {
    if (!target || working) return;
    onClose();
    handoffChat(info.chatId, target.cli, target.ref, sameCli ? "native" : mode);
  };
  const option = (id: "summary" | "transcript", label: string, sub: string, tag?: string) => (
    <button type="button" key={id} className={"ho-opt" + (mode === id ? " is-on" : "")} role="radio" aria-checked={mode === id} onClick={() => setMode(id)}>
      <i className="ho-radio" aria-hidden="true" />
      <span className="ho-opt-text">
        <b>
          {label}
          {tag && <em>{tag}</em>}
        </b>
        <small>{sub}</small>
      </span>
    </button>
  );
  return (
    <AdaptiveSheet open={open} onClose={onClose} variant="drawer" side="right" portal label={t("chatHandoffTitle")}>
      <div className="tm-grabber" />
      <header className="tm-sheet-head">
        <h2>{t("chatHandoffTitle")}</h2>
        <button type="button" className="tm-btn" aria-label={t("closeViewer")} onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <div className="ho-body">
        <p className="ho-sub">{t("chatHandoffSub")}</p>
        {!first && <p className="ho-note">{t("chatHandoffNone")}</p>}
        <div className="ho-grid" role="radiogroup">
          {entries.map((e) => {
            const cur = isCurrent(e);
            const on = !cur && !!target && key(e) === key(target);
            return (
              <button type="button" key={key(e)} className={"ho-agent" + (on ? " is-on" : "") + (cur ? " is-current" : "")} role="radio" aria-checked={on} disabled={cur} onClick={() => setPicked(key(e))}>
                <AgentLogo cli={e.cli} size={20} />
                <span className="ho-agent-text">
                  <b>{agentName(e.cli)}</b>
                  <small>{cur ? t("chatHandoffCurrent") : (identText(e.ident) ?? (e.account === "main" ? "" : e.account))}</small>
                </span>
              </button>
            );
          })}
        </div>
        {target && (
          <>
            <h3 className="ho-h">{t("chatHandoffKnows", { to })}</h3>
            <div className="ho-opts" role="radiogroup">
              {sameCli ? (
                <button type="button" className="ho-opt is-on" role="radio" aria-checked="true">
                  <i className="ho-radio" aria-hidden="true" />
                  <span className="ho-opt-text">
                    <b>{t("chatHandoffNative")}</b>
                    <small>{t("chatHandoffNativeSub")}</small>
                  </span>
                </button>
              ) : (
                <>
                  {option("summary", t("chatHandoffSummary", { from }), t("chatHandoffSummarySub", { from, to }), t("chatHandoffRecommended"))}
                  {option("transcript", t("chatHandoffTranscript"), t("chatHandoffTranscriptSub", { to }))}
                </>
              )}
            </div>
          </>
        )}
        {working && <p className="ho-note">{t("chatHandoffStopFirst")}</p>}
        <button type="button" className="ho-go" disabled={!target || working} onClick={go}>
          {t("chatHandoffGo", { to: to || "…" })}
        </button>
      </div>
    </AdaptiveSheet>
  );
}
