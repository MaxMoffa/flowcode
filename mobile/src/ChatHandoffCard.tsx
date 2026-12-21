import { useState } from "react";
import { briefPeek, type ParsedHandoff } from "../../shared/handoff";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { ChatMarkdown } from "./ChatMarkdown";
import { t } from "./i18n";
import { CloseIcon, SwapIcon } from "./icons";
import "./handoff.css";

/** The first message of an agent that took a chat over: the context card, a peek of the brief and a sheet with all of it. */
export function ChatHandoffCard({ handoff, onLink }: { handoff: ParsedHandoff; onLink: (url: string) => void }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  useEscape(open, close);
  useBackHandler(open, close);
  const { brief, from } = handoff;
  return (
    <div className="chat-resume" role="note">
      <div className="chat-resume-head">
        <span className="chat-resume-icon" aria-hidden="true">
          <SwapIcon />
        </span>
        <span className="chat-resume-text">
          <span className="chat-resume-title">{t("chatHandoffCardTitle")}</span>
          <span className="chat-resume-sub">{t("chatHandoffCardFrom", { from })}</span>
        </span>
      </div>
      <div className="chat-resume-peek">{brief ? briefPeek(brief) : t("chatHandoffCardTranscript", { from })}</div>
      {brief && (
        <div className="chat-resume-foot">
          <button type="button" className="chat-resume-chip is-amber" onClick={() => setOpen(true)}>
            {t("chatHandoffCardRead")}
          </button>
        </div>
      )}
      {brief && (
        <AdaptiveSheet open={open} onClose={close} variant="drawer" side="right" portal label={t("chatHandoffCardTitle")}>
          <div className="tm-grabber" />
          <header className="tm-sheet-head">
            <h2>{t("chatHandoffCardTitle")}</h2>
            <button type="button" className="tm-btn" aria-label={t("closeViewer")} onClick={close}>
              <CloseIcon />
            </button>
          </header>
          <div className="chat-resume-sheet-body">
            <ChatMarkdown text={brief} onLink={onLink} />
          </div>
        </AdaptiveSheet>
      )}
    </div>
  );
}
