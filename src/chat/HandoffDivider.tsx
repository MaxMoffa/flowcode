import { useI18n } from "../i18n";
import { CLI_INFO } from "../agents/cliInfo";
import { agentCliIcon } from "../plugins/icons";
import type { RotationMarker } from "../tabs/types";
import "./accountRotation.css";
import "./handoff.css";

type OpenPrevious = (prev: NonNullable<RotationMarker["prevSession"]>) => void;

/** The divider a handoff to another agent leaves: from-agent logo, to-agent logo, "Handed over to {to}", the time. */
export function HandoffDivider({ marker, onOpenPrevious }: { marker: RotationMarker; onOpenPrevious?: OpenPrevious }) {
  const { t, language } = useI18n();
  const time = new Date(marker.at).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
  return (
    <div className="chat-handoff-divider" role="separator">
      <span className="chat-handoff-pill">
        <span className="chat-handoff-logo is-small">{agentCliIcon(marker.fromCli)}</span>
        <span className="chat-handoff-arrow" aria-hidden="true">→</span>
        <span className="chat-handoff-logo is-small">{agentCliIcon(marker.toCli)}</span>
        <span>{t("chat.handoff.divider", { to: CLI_INFO[marker.toCli].name })}</span>
        <span className="chat-handoff-time">{time}</span>
      </span>
      {marker.prevSession && onOpenPrevious && (
        <button type="button" className="chat-rotation-link" onClick={() => onOpenPrevious(marker.prevSession!)}>
          {t("chat.rotation.openPrevious")}
        </button>
      )}
    </div>
  );
}

/** The pill of a handoff being prepared: a spinner and "{from} is preparing the handover to {to}…", with a way out. */
export function HandoffPending({ from, to, moving, onCancel }: { from: string; to: string; moving: boolean; onCancel?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="chat-handoff-divider" role="status">
      <span className="chat-handoff-pill is-busy">
        <span className="chat-spinner" aria-hidden="true" />
        <span>{moving ? t("chat.handoff.moving") : t("chat.handoff.preparing", { from, to })}</span>
        {!moving && onCancel && (
          <button type="button" className="chat-handoff-abort" onClick={onCancel}>
            {t("chat.handoff.abort")}
          </button>
        )}
      </span>
    </div>
  );
}

/** A muted line where a handed-over chat's history can't be shown. */
export function HandoffMissing({ marker, onOpenPrevious }: { marker: RotationMarker; onOpenPrevious?: OpenPrevious }) {
  const { t } = useI18n();
  return (
    <div className="chat-handoff-missing">
      <span>{t("chat.handoff.unavailable", { agent: CLI_INFO[marker.fromCli].name })}</span>
      {marker.prevSession && onOpenPrevious && (
        <button type="button" className="chat-rotation-link" onClick={() => onOpenPrevious(marker.prevSession!)}>
          {t("chat.rotation.openPrevious")}
        </button>
      )}
    </div>
  );
}

/** The small label that starts a segment of a chat that went through other agents. */
export function SegmentLabel({ cli }: { cli: RotationMarker["fromCli"] }) {
  return (
    <div className="chat-handoff-who">
      <span className="chat-handoff-logo is-small">{agentCliIcon(cli)}</span>
      <span>{CLI_INFO[cli].name}</span>
    </div>
  );
}
