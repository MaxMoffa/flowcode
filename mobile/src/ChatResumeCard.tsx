import { useState } from "react";
import { summaryPeek } from "../../src/chat/resumeSummary";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { ChatMarkdown } from "./ChatMarkdown";
import { t } from "./i18n";
import { CloseIcon } from "./icons";
import { showToast } from "./remote";

/** The origin card of a chat continued from a context summary: a peek and a sheet with the whole summary. */
export function ChatResumeCard({ summary, onLink }: { summary: string; onLink: (url: string) => void }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  useEscape(open, close);
  useBackHandler(open, close);
  const copy = () => {
    void navigator.clipboard.writeText(summary).then(() => showToast(t("chatResumeCopied")));
  };
  return (
    <div className="chat-resume" role="note">
      <div className="chat-resume-head">
        <span className="chat-resume-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 9h16M4 15h16" />
            <path d="M9 5l3 3 3-3M9 19l3-3 3 3" />
          </svg>
        </span>
        <span className="chat-resume-text">
          <span className="chat-resume-title">{t("chatResumeTitle")}</span>
          <span className="chat-resume-sub">{t("chatResumeSubtitle")}</span>
        </span>
      </div>
      <div className="chat-resume-peek">{summaryPeek(summary)}</div>
      <div className="chat-resume-foot">
        <button type="button" className="chat-resume-chip is-amber" onClick={() => setOpen(true)}>
          {t("chatResumeRead")}
        </button>
        <button type="button" className="chat-resume-chip" onClick={copy}>
          {t("chatResumeCopy")}
        </button>
      </div>
      <AdaptiveSheet open={open} onClose={close} variant="drawer" side="right" portal label={t("chatResumeSheetTitle")}>
        <div className="tm-grabber" />
        <header className="tm-sheet-head">
          <h2>{t("chatResumeSheetTitle")}</h2>
          <button type="button" className="tm-btn" aria-label={t("closeViewer")} onClick={close}>
            <CloseIcon />
          </button>
        </header>
        <div className="chat-resume-sheet-body">
          <ChatMarkdown text={summary} onLink={onLink} />
          <button type="button" className="chat-resume-chip is-block" onClick={copy}>
            {t("chatResumeCopy")}
          </button>
        </div>
      </AdaptiveSheet>
    </div>
  );
}
