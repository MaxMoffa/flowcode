import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { t, useI18n } from "../../i18n";
import { useExitGhost } from "../../hooks/useExitGhost";
import { pairDesktop, type PairTicket } from "./authApi";
import { useCountdown } from "./ConnectionStates";
import "../../dialog/modal.css";
import "../../settings/settings-page.css";
import "./account.css";

/** The server may send the expiry in seconds or milliseconds. */
const toMs = (at: number) => (at < 1e12 ? at * 1000 : at);

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="settings-choice"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 1500);
        }, () => {});
      }}
    >
      {done ? t("common.copied") : label}
    </button>
  );
}

/** "Collega app desktop": a ticket and a one-time code bound to this user, to paste into the desktop app's "Connect another PC". */
export function PairDesktopDialog({ onClose }: { onClose: () => void }) {
  useI18n();
  const exitRef = useExitGhost<HTMLDivElement>();
  const [pair, setPair] = useState<PairTicket | null>(null);
  const [failed, setFailed] = useState(false);

  const issue = useCallback(() => {
    setPair(null);
    setFailed(false);
    pairDesktop().then(setPair, () => setFailed(true));
  }, []);
  useEffect(issue, [issue]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const left = useCountdown(pair ? toMs(pair.expiresAt) : 0);
  const expired = !!pair && left === 0;
  const mm = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;

  return createPortal(
    <div ref={exitRef} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel account-dialog" role="dialog" aria-modal="true" aria-label={t("account.pair.title")}>
        <div className="account-dialog-title">{t("account.pair.title")}</div>
        <span className="settings-field-hint">{t("account.pair.hint")}</span>
        {failed && (
          <span className="settings-field-hint is-error" role="alert">
            {t("account.pair.failed")}
          </span>
        )}
        {pair && (
          <>
            <div className="account-secret">
              <small>{t("account.pair.ticket")}</small>
              <code className="account-secret-value is-wrap">{pair.ticket}</code>
              <CopyButton text={pair.ticket} label={t("account.pair.copyTicket")} />
            </div>
            <div className="account-secret">
              <small>{t("account.pair.code")}</small>
              <b className="account-secret-value is-code">{pair.code}</b>
              <CopyButton text={pair.code} label={t("account.pair.copyCode")} />
            </div>
            <span className={"settings-field-hint" + (expired ? " is-error" : "")}>{expired ? t("account.pair.expired") : t("account.pair.expires", { time: mm })}</span>
          </>
        )}
        <div className="account-dialog-actions">
          {(expired || failed) && (
            <button type="button" className="settings-choice" onClick={issue}>
              {t("account.pair.again")}
            </button>
          )}
          <button type="button" className="settings-choice is-primary" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
