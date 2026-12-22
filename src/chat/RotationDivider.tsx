import { useI18n } from "../i18n";
import { CLI_INFO } from "../agents/cliInfo";
import { accountText, entryForRef, useProfiles } from "../profiles/profiles";
import type { RotationMarker } from "../tabs/types";
import "./accountRotation.css";

/** The thin divider an account switch leaves in the timeline: "↻ Continued with b — a at its limit until 18:00", with a link back to the chat a handoff left. */
export function RotationDivider({ marker, onOpenPrevious }: { marker: RotationMarker; onOpenPrevious?: (prev: NonNullable<RotationMarker["prevSession"]>) => void }) {
  const { t, language } = useI18n();
  const profiles = useProfiles();
  const other = marker.fromCli !== marker.toCli;
  const name = (cli: RotationMarker["fromCli"], ref: string | null | undefined) => {
    const account = accountText(entryForRef(profiles, ref, cli)?.ident, t("profiles.apiKey"), false);
    // Across agents the account alone is ambiguous: the agent comes first.
    return other ? [CLI_INFO[cli].name, account].filter(Boolean).join(" · ") : (account ?? CLI_INFO[cli].name);
  };
  const to = marker.names?.to ?? name(marker.toCli, marker.toRef);
  const from = marker.names?.from ?? name(marker.fromCli, marker.fromRef);
  const time = marker.resetAt ? new Date(marker.resetAt).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" }) : null;
  const text = marker.failed
    ? t("chat.rotation.failed", { from })
    : marker.reason === "manual"
      ? t("chat.rotation.manual", { to, from })
      : time
        ? t("chat.rotation.limit", { to, from, time })
        : t("chat.rotation.limitNoTime", { to, from });
  return (
    <div className="chat-rotation" role="separator">
      <span className="chat-rotation-text">{text}</span>
      {marker.prevSession && onOpenPrevious && (
        <button type="button" className="chat-rotation-link" onClick={() => onOpenPrevious(marker.prevSession!)}>
          {t("chat.rotation.openPrevious")}
        </button>
      )}
    </div>
  );
}
