import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import { useI18n } from "../i18n";
import type { DefaultKind } from "./chatDefaults";

/** The word beside the name of what new chats start with. */
export function DefaultTag({ kind }: { kind: DefaultKind }) {
  const { t } = useI18n();
  return <span className="chat-default-tag">{t(kind === "model" ? "chat.model.default" : "chat.mode.default")}</span>;
}

/** The star at the end of a row: makes it what new chats start with, or (on the default) goes back to the agent's own choice. The open chat stays as it is. */
export function DefaultStar({ kind, on, agent, onToggle }: { kind: DefaultKind; on: boolean; agent: AgentCli; onToggle: () => void }) {
  const { t } = useI18n();
  const label = t(on ? `chat.${kind}.clearDefault` : `chat.${kind}.setDefault`, { agent: CLI_INFO[agent]?.label ?? agent });
  return (
    <button type="button" tabIndex={-1} className="chat-mode-star" title={label} aria-label={label} aria-pressed={on} onClick={onToggle}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z" />
      </svg>
    </button>
  );
}
