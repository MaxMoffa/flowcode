import { useEffect, useState } from "react";
import { liveConsents, type BrowserConsentInfo, type RemoteConsentChoice } from "../../src/browser/consentRemote";
import { buzz } from "./haptics";
import { t, type Key } from "./i18n";
import { agentName } from "./common";
import { answerBrowserConsent } from "./chats";
import { useRemoteSelector } from "./remote";

/** Deny on the left, the main answer under the thumb. */
const BUTTONS: Record<BrowserConsentInfo["card"], { choice: RemoteConsentChoice; key: Key; main?: boolean }[]> = {
  access: [
    { choice: "deny", key: "chatBrowserDeny" },
    { choice: "read", key: "chatBrowserRead" },
    { choice: "full", key: "chatBrowserSession", main: true },
  ],
  eval: [
    { choice: "deny", key: "chatBrowserDeny" },
    { choice: "site", key: "chatBrowserEvalSite" },
    { choice: "once", key: "chatBrowserEvalOnce", main: true },
  ],
  interact: [
    { choice: "deny", key: "chatBrowserDeny" },
    { choice: "once", key: "chatBrowserOnce" },
    { choice: "site", key: "chatBrowserSite", main: true },
  ],
};

/** The questions an agent's use of the desktop's in-app browser raises, answered from the phone: same card as the permission request (`chat-perm`). The desktop settles each one and says so; one answer wins. */
export function BrowserConsentBar({ consents }: { consents: readonly BrowserConsentInfo[] | undefined }) {
  const [, tick] = useState(0);
  const [answered, setAnswered] = useState<string | null>(null);
  const live = liveConsents(consents);
  const first = live[0];
  const next = live.reduce((min, c) => Math.min(min, c.expiresAt), Infinity);
  // The card goes when the desktop gave up on it.
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(50, next - Date.now() + 20));
    return () => clearTimeout(timer);
  }, [next]);
  useEffect(() => setAnswered(null), [first?.id]);
  // A dropped link can lose the answer; the question is replayed once back, so it can be given again.
  const status = useRemoteSelector((s) => s.status);
  useEffect(() => {
    if (status !== "online") setAnswered(null);
  }, [status]);
  if (!first) return null;

  const agent = first.agent ? agentName(first.agent) : t("chatBrowserAnAgent");
  const title = first.card === "access" ? t("chatBrowserAccess", { agent }) : first.card === "eval" ? t("chatBrowserEval", { agent }) : t("chatBrowserInteract", { agent, host: first.target });
  const detail = first.card === "eval" ? (first.code ?? "") : first.target;
  const answer = (choice: RemoteConsentChoice) => {
    if (answered) return;
    buzz(choice === "deny" ? "deny" : "ok");
    const id = first.id;
    setAnswered(id);
    void answerBrowserConsent(id, choice).then((ok) => {
      if (!ok) setAnswered((a) => (a === id ? null : a));
    });
  };
  return (
    <div className="chat-perm" role="group" aria-label={title}>
      <i className="chat-dot is-warn" aria-hidden="true" />
      <div className="chat-perm-card">
        <div className="chat-perm-head">
          <span className="chat-perm-eyebrow">{t("chatBrowserEyebrow")}</span>
          {live.length > 1 && <span className="chat-perm-more">{t("chatPermMore", { n: live.length - 1 })}</span>}
        </div>
        <div className="chat-perm-title">{title}</div>
        {detail && <div className="chat-perm-where mono">{detail}</div>}
        <div className="chat-perm-options">
          {BUTTONS[first.card].map((b) => (
            <button key={b.choice} type="button" className={"chat-perm-btn" + (b.main ? " is-primary" : "")} disabled={answered !== null} onClick={() => answer(b.choice)}>
              {t(b.key)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
