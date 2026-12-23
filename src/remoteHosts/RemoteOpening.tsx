import { useState } from "react";
import { cliName } from "../agents/cliInfo";
import { isAgentCli } from "../../shared/agentRegistry";
import { t, useI18n } from "../i18n";
import { copyText } from "../lib/clipboard";
import { useSecondTick } from "../lib/useSecondTick";
import { useAuthUser } from "../web/auth/authStore";
import { HostSignIn } from "./HostSignIn";
import { homeRelative } from "./launcherHelpers";
import { RemoteChatLoading } from "./RemoteChatView";
import { dismissPendingTab, useHost, type PendingTab } from "./remoteHosts";
import { startOnHost, type RemoteLaunch } from "./remoteNewTabSource";
import "../settings/settings-page.css";
import "./project-launcher.css";

/** A chat that opens quickly only shows its loading view: the panel would just flash. */
const PANEL_AFTER_MS = 4000;

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The content of a ghost tab asked for with `startOnHost`: what the host is doing, or why no tab came and what to do. */
export function RemoteOpening({ hostId, ghost }: { hostId: string; ghost: PendingTab }) {
  useI18n();
  useSecondTick();
  const host = useHost(hostId);
  const authUser = useAuthUser();
  const [signingIn, setSigningIn] = useState(false);
  const chat = ghost.kind === "chat";
  const { failure, step } = ghost;
  const waited = Date.now() - ghost.startedAt;

  if (!failure && !chat) return <div className="terminal-container remote-ghost-terminal">{t("remoteHosts.openingTerminal")}</div>;
  if (!failure && !step && waited < PANEL_AFTER_MS) return <RemoteChatLoading />;

  const launch = ghost.launch!;
  const agent = ghost.agent ? cliName(ghost.agent) : "";
  const home = (authUser ?? host?.user)?.home;
  const folder = launch.cwd ? (home ? homeRelative(launch.cwd, home) : launch.cwd) : "";
  const again = (next: RemoteLaunch) => {
    dismissPendingTab(hostId);
    startOnHost(hostId, host?.caps ?? [], next);
  };
  const button = (label: string, onClick: () => void, primary = false) => (
    <button type="button" className={"settings-choice" + (primary ? " is-primary" : "")} onClick={onClick}>
      {label}
    </button>
  );
  const inTerminal = chat && button(t("opening.terminal"), () => again({ cwd: launch.cwd, profile: launch.profile }));
  const title = !failure
    ? step === "download" ? t("opening.download.title") : t("opening.title", { agent })
    : failure.timeout
      ? t("opening.timeout.title")
      : !chat
        ? t("opening.failed.terminalTitle")
        : failure.auth ? t("opening.auth.title", { agent }) : t("opening.failed.title", { agent });

  return (
    <div className="pl-page">
      <div className="pl pl-open" role={failure ? "alert" : "status"}>
        {!failure && <span className="chat-spinner" aria-hidden="true" />}
        <h1 className="pl-title">{title}</h1>
        {folder && <span className="pl-crumb">{folder}</span>}
        {!failure ? (
          <>
            {step === "download" && <span className="pl-sub">{t("opening.download.body", { agent })}</span>}
            {/* Hidden from screen readers: a status that changes every second would be read out every second. */}
            <span className="pl-crumb" aria-hidden="true">
              {elapsed(waited)}
            </span>
            <div className="pl-open-actions">
              {button(t("opening.cancel"), () => dismissPendingTab(hostId))}
              {inTerminal}
            </div>
          </>
        ) : failure.timeout ? (
          <>
            <span className="pl-sub">{t(chat ? "opening.timeout.chat" : "opening.timeout.terminal")}</span>
            <div className="pl-open-actions">
              {button(t("opening.retry"), () => again(launch), true)}
              {inTerminal}
              {button(t("opening.close"), () => dismissPendingTab(hostId))}
            </div>
          </>
        ) : chat && failure.auth && isAgentCli(ghost.agent) ? (
          <>
            <span className="pl-sub">{t("opening.auth.body")}</span>
            <div className="pl-open-actions">
              {button(t("opening.auth.signIn"), () => setSigningIn(true), true)}
              {inTerminal}
              {button(t("opening.cancel"), () => dismissPendingTab(hostId))}
            </div>
            {signingIn && <HostSignIn hostId={hostId} cli={ghost.agent} profile={launch.profile} onClose={() => setSigningIn(false)} onSignedIn={() => again(launch)} />}
          </>
        ) : (
          <>
            {failure.message && <pre className="pl-open-error">{failure.message}</pre>}
            <div className="pl-open-actions">
              {button(t("opening.retry"), () => again(launch), true)}
              {inTerminal}
              {button(t("opening.copy"), () => void copyText([title, launch.cwd, failure.message].filter(Boolean).join("\n")))}
              {button(t("opening.close"), () => dismissPendingTab(hostId))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
