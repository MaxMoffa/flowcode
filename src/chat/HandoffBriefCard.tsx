import { useState } from "react";
import { useI18n } from "../i18n";
import { briefPeek, type ParsedHandoff } from "../../shared/handoff";
import { ChatMarkdown } from "./ChatMarkdown";
import "./resume-summary.css";
import "./handoff.css";

/** The first message of a chat handed over from another agent: what it was told, as a card instead of a user bubble. */
export function HandoffBriefCard({ handoff }: { handoff: ParsedHandoff }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { brief } = handoff;
  const side = brief ? t("chat.handoff.cardSummary", { from: handoff.from }) : t("chat.handoff.cardTranscript", { from: handoff.from });
  return (
    <div className="chat-resume chat-handoff-card" role="note">
      <div className="chat-resume-head">
        <span className="chat-resume-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 7h12l-3-3M17 17H5l3 3" />
          </svg>
        </span>
        <span className="chat-resume-text">
          <span className="chat-resume-title">{t("chat.handoff.cardTitle")}</span>
        </span>
        {brief ? (
          <button type="button" className="chat-handoff-side" aria-expanded={open} title={t(open ? "chat.handoff.hide" : "chat.handoff.show")} onClick={() => setOpen((v) => !v)}>
            {side} {open ? "▾" : "▸"}
          </button>
        ) : (
          <span className="chat-handoff-side is-plain">{side}</span>
        )}
      </div>
      {brief &&
        (open ? (
          <div className="chat-resume-body">
            <ChatMarkdown text={brief} />
          </div>
        ) : (
          <div className="chat-resume-peek" role="button" tabIndex={0} onClick={() => setOpen(true)} onKeyDown={(e) => e.key === "Enter" && setOpen(true)}>
            {briefPeek(brief)}
          </div>
        ))}
    </div>
  );
}
