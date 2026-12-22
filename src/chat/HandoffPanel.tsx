import { useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import { useAvailableClis } from "../agents/useAvailableClis";
import { agentCliIcon } from "../plugins/icons";
import { accountBlockedLookup } from "../notifications/limitResetWatcher";
import { rotationCandidates } from "../profiles/rotation";
import { accountText, baseProfileId, entriesOf, entryForRef, useProfiles, type ProfileEntry, type ProfilesState } from "../profiles/profiles";
import type { HandoffMode } from "../../shared/handoff";
import "./handoff.css";

export const sameEntry = (a: ProfileEntry, b: ProfileEntry) => a.cli === b.cli && a.account === b.account;

/** Where the panel's accounts come from: another PC's profiles and agents, for a chat that runs there. */
export interface HandoffSource {
  profiles: Pick<ProfilesState, "profiles" | "default_entries">;
  installed: readonly AgentCli[];
}

/** The entries a chat of `agent` under `profileId` can be handed to (installed and signed in), and the one it is on. */
export function useHandoffEntries(agent: AgentCli, profileId: string | null | undefined, source?: HandoffSource) {
  const ownProfiles = useProfiles();
  const ownInstalled = useAvailableClis();
  const profiles = source?.profiles ?? ownProfiles;
  const installed = source?.installed ?? ownInstalled;
  return useMemo(() => {
    const entries = entriesOf(profiles, baseProfileId(profileId)).filter((e) => e.logged_in && installed.includes(e.cli));
    const current = entryForRef(profiles, profileId, agent);
    return { entries, current, others: entries.filter((e) => !current || !sameEntry(e, current)) };
  }, [profiles, installed, profileId, agent]);
}

/** The first `max` accounts a chat at its usage limit can move to (the rotation order, free ones only). */
export function useLimitChips(agent: AgentCli, profileId: string | null | undefined, enabled: boolean, max = 2): ProfileEntry[] {
  const profiles = useProfiles();
  const installed = useAvailableClis();
  if (!enabled) return [];
  const blocked = accountBlockedLookup();
  const now = Date.now();
  return rotationCandidates(
    entriesOf(profiles, baseProfileId(profileId)),
    { cli: agent, ref: profileId },
    (e) => (blocked(CLI_INFO[e.cli].pluginId, e.ref ?? undefined) ?? 0) > now,
    (cli) => installed.includes(cli),
  ).slice(0, max);
}

/** "Continue this chat with…": where the chat goes and what the new agent gets to know. Replaces the session menu in its popover. */
export function HandoffPanel({ agent, profileId, canStart, source, onStart, onBack }: {
  agent: AgentCli;
  profileId: string | null | undefined;
  canStart: boolean;
  source?: HandoffSource;
  onStart: (entry: ProfileEntry, mode: HandoffMode | "native") => void;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const { entries, current, others } = useHandoffEntries(agent, profileId, source);
  const [picked, setPicked] = useState<ProfileEntry | null>(null);
  const [mode, setMode] = useState<HandoffMode>("summary");
  const selected = picked ?? others[0] ?? null;
  const fromName = CLI_INFO[agent].name;
  const native = !!selected && selected.cli === agent;
  const account = (e: ProfileEntry) => accountText(e.ident, t("profiles.apiKey"), false);
  return (
    <div className="chat-handoff-panel">
      <div className="chat-handoff-title">
        <button type="button" className="chat-handoff-back" aria-label={t("chat.handoff.back")} title={t("chat.handoff.back")} onClick={onBack}>
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 6l-6 6 6 6" />
          </svg>
        </button>
        <span>{t("chat.handoff.title")}</span>
      </div>
      {others.length === 0 ? (
        <div className="chat-handoff-empty">{t("chat.handoff.none")}</div>
      ) : (
        <>
          <div className="chat-handoff-grid" role="radiogroup" aria-label={t("chat.handoff.title")}>
            {entries.map((e) => {
              const isCurrent = !!current && sameEntry(e, current);
              const on = !!selected && sameEntry(e, selected);
              return (
                <button
                  key={`${e.cli}:${e.account}`}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={isCurrent}
                  className={"chat-handoff-cell" + (on ? " is-on" : "")}
                  onClick={() => setPicked(e)}
                >
                  <span className="chat-handoff-logo">{agentCliIcon(e.cli)}</span>
                  <span className="chat-handoff-name">{CLI_INFO[e.cli].name}</span>
                  <small>{isCurrent ? t("chat.handoff.current") : (account(e) ?? "")}</small>
                </button>
              );
            })}
          </div>
          {selected && (
            <>
              <div className="chat-handoff-cap">{t("chat.handoff.knows")}</div>
              {native ? (
                <div className="chat-handoff-opt is-on" role="radio" aria-checked="true">
                  <i aria-hidden="true" />
                  <span>
                    <b>{t("chat.handoff.native")}</b>
                    <small>{t("chat.handoff.nativeHint")}</small>
                  </span>
                </div>
              ) : (
                <div role="radiogroup" aria-label={t("chat.handoff.knows")}>
                  <button type="button" role="radio" aria-checked={mode === "summary"} className={"chat-handoff-opt" + (mode === "summary" ? " is-on" : "")} onClick={() => setMode("summary")}>
                    <i aria-hidden="true" />
                    <span>
                      <b>
                        {t("chat.handoff.summary", { from: fromName })}
                        <em>{t("chat.handoff.recommended")}</em>
                      </b>
                      <small>{t("chat.handoff.summaryHint", { from: fromName })}</small>
                    </span>
                  </button>
                  <button type="button" role="radio" aria-checked={mode === "transcript"} className={"chat-handoff-opt" + (mode === "transcript" ? " is-on" : "")} onClick={() => setMode("transcript")}>
                    <i aria-hidden="true" />
                    <span>
                      <b>{t("chat.handoff.transcript")}</b>
                      <small>{t("chat.handoff.transcriptHint")}</small>
                    </span>
                  </button>
                </div>
              )}
            </>
          )}
          {!canStart && <div className="chat-handoff-hint">{t("chat.handoff.stopFirst")}</div>}
          <div className="chat-handoff-foot">
            <button type="button" className="chat-btn" onClick={onBack}>
              {t("chat.handoff.cancel")}
            </button>
            <button type="button" className="chat-btn is-primary" disabled={!canStart || !selected} onClick={() => selected && onStart(selected, native ? "native" : mode)}>
              {t("chat.handoff.go", { to: selected ? CLI_INFO[selected.cli].name : "" })}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
