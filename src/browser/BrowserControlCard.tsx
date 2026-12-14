import { useEffect, useState } from "react";
import { useI18n } from "../i18n";
import { cliName } from "../agents/cliInfo";
import { useControlConsents } from "./control";
import { liveConsents, type BrowserConsentInfo } from "./consentRemote";
import type { ConsentChoice, ControlCard } from "./controlPolicy";
import "./browser-control.css";

const BrowserIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <rect x="1.5" y="2.5" width="13" height="10" rx="1.5" />
    <path d="M1.5 5.5h13" />
  </svg>
);

/** One consent card: what the agent wants and the buttons its kind offers. Used for the local question and for a mirrored one. */
function ConsentCard({ card, target, code, agent: agentCli, onAnswer }: { card: ControlCard; target: string; code?: string; agent?: string; onAnswer: (choice: ConsentChoice) => void }) {
  const { t } = useI18n();
  const agent = agentCli ? cliName(agentCli) : t("browserControl.anAgent");
  const buttons: { choice: ConsentChoice; label: string; tone?: "main" | "ghost" }[] =
    card === "access"
      ? [
          { choice: "full", label: t("browserControl.access.session"), tone: "main" },
          { choice: "read", label: t("browserControl.access.read") },
          { choice: "deny", label: t("browserControl.deny"), tone: "ghost" },
        ]
      : card === "eval"
        ? [
            { choice: "once", label: t("browserControl.eval.once"), tone: "main" },
            { choice: "site", label: t("browserControl.eval.site") },
            { choice: "deny", label: t("browserControl.deny"), tone: "ghost" },
          ]
        : [
            { choice: "site", label: t("browserControl.interact.site"), tone: "main" },
            { choice: "once", label: t("browserControl.interact.once") },
            { choice: "deny", label: t("browserControl.deny"), tone: "ghost" },
          ];
  const detail = card === "access" ? (target ? `▸ ${target}` : "") : (code ?? "");
  return (
    <div className="bctl-card" role="alertdialog" aria-label={t(`browserControl.${card}.title`, { agent })}>
      <h4>
        <span className="bctl-card-ic">{card === "eval" ? "{ }" : <BrowserIcon />}</span>
        {t(`browserControl.${card}.title`, { agent })}
      </h4>
      <p>{t(`browserControl.${card}.body`, { host: target })}</p>
      {detail && <div className={"bctl-card-target" + (card === "eval" ? " is-code" : "")}>{detail}</div>}
      <div className="bctl-card-row">
        {buttons.map((b) => (
          <button key={b.choice} type="button" className={"bctl-btn" + (b.tone ? ` is-${b.tone}` : "")} onClick={() => onAnswer(b.choice)}>
            {b.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The consents of a chat / terminal on another device, minus the ones whose time ran out (re-rendered when the next one does). */
function useLiveConsents(list: readonly BrowserConsentInfo[]): BrowserConsentInfo[] {
  const [, tick] = useState(0);
  const live = liveConsents(list);
  const next = live.reduce((min, c) => Math.min(min, c.expiresAt), Infinity);
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => tick((n) => n + 1), Math.max(50, next - Date.now() + 20));
    return () => clearTimeout(timer);
  }, [next]);
  return live;
}

/** Cards mirrored from the host this chat / terminal runs on (the viewer is a PC client of it), answered through `answer`. */
export interface RemoteConsents {
  consents: readonly BrowserConsentInfo[];
  answer: (id: string, choice: ConsentChoice) => void;
}

function RemoteCards({ remote, terminal }: { remote: RemoteConsents; terminal?: boolean }) {
  const live = useLiveConsents(remote.consents);
  if (live.length === 0) return null;
  return (
    <div className={"bctl-cards" + (terminal ? " is-terminal" : "")}>
      {live.map((c) => (
        <ConsentCard key={c.id} card={c.card} target={c.target} code={c.code} agent={c.agent} onAnswer={(choice) => remote.answer(c.id, choice)} />
      ))}
    </div>
  );
}

/** The questions an agent's browser use raises, shown where its chat / terminal is: one card per open question. */
export function BrowserControlCards({ hostId, terminal, remote }: { hostId: string | null; terminal?: boolean; remote?: RemoteConsents }) {
  const consents = useControlConsents(remote ? null : hostId);
  if (remote) return <RemoteCards remote={remote} terminal={terminal} />;
  if (consents.length === 0) return null;
  return (
    <div className={"bctl-cards" + (terminal ? " is-terminal" : "")}>
      {consents.map((c) => (
        <ConsentCard key={c.id} card={c.card} target={c.target} code={c.code} agent={c.agent} onAnswer={(choice) => c.answer(choice)} />
      ))}
    </div>
  );
}
