import { useEffect, useState, type ReactNode } from "react";
import { t, useI18n } from "../../i18n";
import "./auth.css";

/** Whole seconds until `at` (epoch ms), counted down once a second. */
export function useCountdown(at: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [at]);
  return Math.max(0, Math.ceil((at - now) / 1000));
}

function Frame({ cover, children }: { cover: boolean; children: ReactNode }) {
  return (
    <div className={"conn-state" + (cover ? " is-cover" : "")} role="status">
      <div className="conn-card">{children}</div>
    </div>
  );
}

/** "Connessione…" while the page opens its link to the server. */
export function ConnectingCard({ cover }: { cover: boolean }) {
  useI18n();
  return (
    <Frame cover={cover}>
      <div className="conn-spin" aria-hidden="true" />
      <b className="conn-title">{t("auth.conn.connecting")}</b>
      <span className="conn-sub">{t("auth.conn.connectingHint")}</span>
    </Frame>
  );
}

/** The server did not answer: when the next try is, and a way to ask now. */
export function UnreachableCard({ retryAt, cover, onRetry }: { retryAt: number; cover: boolean; onRetry: () => void }) {
  useI18n();
  const left = useCountdown(retryAt);
  return (
    <Frame cover={cover}>
      <b className="conn-title is-error">{t("auth.conn.unreachable")}</b>
      <span className="conn-sub">{left > 0 ? t("auth.conn.retryIn", { s: left }) : t("auth.conn.retrying")}</span>
      <button type="button" className="settings-choice" onClick={onRetry}>
        {t("auth.conn.retryNow")}
      </button>
    </Frame>
  );
}

/** The session ended (expired, closed from another browser, user disabled): the tabs stay on the server. */
export function ExpiredCard({ cover, onSignIn }: { cover: boolean; onSignIn: () => void }) {
  useI18n();
  return (
    <Frame cover={cover}>
      <b className="conn-title">{t("auth.conn.expired")}</b>
      <span className="conn-sub">{t("auth.conn.expiredHint")}</span>
      <button type="button" className="settings-choice is-primary" onClick={onSignIn}>
        {t("auth.conn.signInAgain")}
      </button>
    </Frame>
  );
}
