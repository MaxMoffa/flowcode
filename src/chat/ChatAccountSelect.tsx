import { useRef, useState } from "react";
import { useI18n } from "../i18n";
import { useOutsideClose } from "../hooks/useOutsideClose";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import { agentCliIcon } from "../plugins/icons";
import { accountText, baseProfileId, entriesOf, entryForRef, useProfiles, type ProfileEntry } from "../profiles/profiles";
import "./accountRotation.css";

/** The composer's account pill: who the chat runs as, and a menu to move it to another signed-in account of its profile (any agent). Hidden unless the profile has two or more. */
export function ChatAccountSelect({ agent, profileId, disabled, onPick }: { agent: AgentCli; profileId: string | null; disabled: boolean; onPick: (entry: ProfileEntry) => void }) {
  const { t } = useI18n();
  const profiles = useProfiles();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  useOutsideClose(open, [anchorRef], () => setOpen(false), { escape: true });
  const signedIn = entriesOf(profiles, baseProfileId(profileId)).filter((e) => e.logged_in);
  const current = entryForRef(profiles, profileId, agent);
  if (!current || signedIn.length < 2) return null;
  const text = (e: ProfileEntry) => accountText(e.ident, t("profiles.apiKey"), false) ?? e.account;
  const title = `${t("chat.account.title")}: ${CLI_INFO[current.cli].name} · ${text(current)}`;
  return (
    <div className="chat-mode-anchor chat-account-anchor" ref={anchorRef}>
      <button
        type="button"
        className="chat-mode-pill chat-account-pill"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={disabled ? t("chat.account.busy") : title}
        aria-label={title}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="chat-account-icon" aria-hidden="true">{agentCliIcon(current.cli)}</span>
        <span className="chat-mode-name">{text(current)}</span>
      </button>
      {open && (
        <div className="chat-menu chat-mode-menu chat-account-menu" role="menu" aria-label={t("chat.account.title")}>
          <div className="chat-mode-caption">{t("chat.account.title")}</div>
          {signedIn.map((e) => {
            const selected = e.cli === current.cli && e.account === current.account;
            return (
              <button
                key={`${e.cli}:${e.account}`}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={`chat-account-item${selected ? " is-selected" : ""}`}
                onClick={() => {
                  setOpen(false);
                  if (!selected) onPick(e);
                }}
              >
                <span className="chat-account-icon" aria-hidden="true">{agentCliIcon(e.cli)}</span>
                <span className="chat-account-text">
                  <span className="chat-mode-title">{CLI_INFO[e.cli].name}</span>
                  <span className="chat-mode-desc">{text(e)}</span>
                </span>
                {selected && <span className="chat-account-check" aria-hidden="true">✓</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
