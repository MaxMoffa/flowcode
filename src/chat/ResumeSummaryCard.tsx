import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { ChatMarkdown } from "./ChatMarkdown";
import { summaryPeek } from "./resumeSummary";
import "./resume-summary.css";

/** The origin card of a chat that continued from a context summary: what it picked up from, with the summary on demand. */
export function ResumeSummaryCard({ summary }: { summary: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    void navigator.clipboard.writeText(summary).then(() => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    });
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
          <span className="chat-resume-title">{t("chat.resume.title")}</span>
          <span className="chat-resume-sub">{t("chat.resume.subtitle")}</span>
        </span>
      </div>
      {open ? (
        <div className="chat-resume-body">
          <ChatMarkdown text={summary} />
        </div>
      ) : (
        <div className="chat-resume-peek">{summaryPeek(summary)}</div>
      )}
      <div className="chat-resume-foot">
        <button type="button" className="chat-resume-chip is-amber" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? t("chat.resume.hide") : t("chat.resume.read")}
        </button>
        <button type="button" className="chat-resume-chip" onClick={copy}>
          {copied ? t("chat.resume.copied") : t("chat.resume.copy")}
        </button>
      </div>
    </div>
  );
}
