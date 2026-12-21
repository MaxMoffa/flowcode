import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { HostAgentVersion } from "../../shared/remote-types";
import type { ProviderAuthTarget } from "../../shared/providerAuth";
import { isAgentCli } from "../../shared/agentRegistry";
import { cliName } from "../agents/cliInfo";
import { hasUpdate } from "../agents/agentUpdates";
import { openUrlInPreview } from "../browser/browserStore";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { t, useI18n, type MessageKey } from "../i18n";
import { agentCliIcon } from "../plugins/icons";
import { useHost, useHostState } from "../remoteHosts/remoteHosts";
import { AuthError, patchMe } from "../web/auth/authApi";
import { getAuth, setAuth, useAuthUser } from "../web/auth/authStore";
import { WEB_HOST_ID } from "../web/isWeb";
import { SettingRow, SettingsGroup } from "./SettingsControls";
import { fetchHostAgents, hostProviderAuthTransport, runHostAgentOp, type HostAgentsReport } from "./hostAgents";
import "./agent-updates.css";

/** Loaded when a sign-in opens: it brings xterm along. */
const ProviderAuthDialog = lazy(() => import("../../shared/ProviderAuthDialog").then((m) => ({ default: m.ProviderAuthDialog })));

interface Run {
  running: boolean;
  line: string;
  error: string | null;
}

const transport = hostProviderAuthTransport(WEB_HOST_ID);

function sourceLabel(source: string): string {
  const key = `settings.agentsHost.source.${source}`;
  const own = t(key as MessageKey);
  if (own !== key) return own;
  const shared = t(`agentUpdates.source.${source}` as MessageKey);
  return shared === `agentUpdates.source.${source}` ? source : shared;
}

function AgentHostRow({
  agent,
  run,
  admin,
  loggedIn,
  onInstall,
  onRemove,
  onSignIn,
}: {
  agent: HostAgentVersion;
  run: Run | undefined;
  admin: boolean;
  /** true / false when the host said, undefined when it didn't. */
  loggedIn: boolean | undefined;
  onInstall: () => void;
  onRemove: () => void;
  onSignIn: () => void;
}) {
  const [newsOpen, setNewsOpen] = useState(false);
  const installed = !!agent.installed;
  const update = installed && hasUpdate(agent) && agent.canUpdate;
  const latest = agent.latest ?? "";
  const running = !!run?.running;
  const news = agent.news.slice(0, 3);
  const shown = newsOpen ? news : news.slice(0, 1);
  const source = sourceLabel(agent.source);

  let pill: ReactNode = null;
  if (running) pill = <span className="settings-pill agent-pill-run">{t("settings.agentsHost.working")}</span>;
  else if (run?.error) pill = <span className="settings-pill agent-pill-err">{t("agentUpdates.pill.failed")}</span>;
  else if (!installed) pill = <span className="settings-pill agent-pill-mute">{t("agentUpdates.pill.missing")}</span>;
  else if (update) pill = <span className="settings-pill is-warn">{t("agentUpdates.pill.available", { version: latest })}</span>;
  else if (agent.latest) pill = <span className="settings-pill agent-pill-ok">{t("settings.agentsHost.upToDate")}</span>;

  const desc = (
    <>
      {installed ? t("agentUpdates.current", { version: agent.installed ?? "", source }) : agent.canInstall ? t("settings.agentsHost.notInstalled") : t("settings.agentsHost.notInstalledFixed")}
      {installed && loggedIn !== undefined && (
        <span className="settings-row-status">{loggedIn ? t("settings.agentsHost.signedIn") : t("settings.agentsHost.signedOut")}</span>
      )}
      {update && shown.length > 0 && (
        <ul className="agent-news">
          {shown.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {update && (news.length > 1 || agent.notesUrl) && (
        <span className="settings-row-status">
          {news.length > 1 && (
            <button type="button" className="agent-link" onClick={() => setNewsOpen((v) => !v)}>
              {newsOpen ? t("agentUpdates.news.less") : t("agentUpdates.news.more", { n: news.length - 1 })}
            </button>
          )}
          {news.length > 1 && agent.notesUrl && " · "}
          {agent.notesUrl && (
            <button type="button" className="agent-link" onClick={() => openUrlInPreview(agent.notesUrl as string)}>
              {t("agentUpdates.notes")}
            </button>
          )}
        </span>
      )}
      {running && run?.line && <span className="settings-row-status agent-mono">{run.line}</span>}
      {!running && run?.error && <span className="settings-row-status is-error">{run.error}</span>}
    </>
  );

  return (
    <div className={"settings-row agent-row" + (!installed ? " is-dim" : "")}>
      <div className="settings-row-text">
        <div className="settings-row-label agent-label">
          <span className="agent-ico">{agentCliIcon(agent.id)}</span>
          {cliName(agent.id)}
          {pill}
        </div>
        <div className="settings-row-desc agent-desc">{desc}</div>
      </div>
      <div className="settings-row-control">
        <div className="agent-row-btns">
          {installed && isAgentCli(agent.id) && (
            <button type="button" className="settings-choice" disabled={running} onClick={onSignIn}>
              {t("settings.agentsHost.signIn")}
            </button>
          )}
          {admin && !installed && agent.canInstall && (
            <button type="button" className="settings-choice is-primary" disabled={running} onClick={onInstall}>
              {t("settings.agentsHost.install")}
            </button>
          )}
          {admin && update && (
            <button type="button" className="settings-choice is-primary" disabled={running} onClick={onInstall}>
              {t("agentUpdates.update", { version: latest })}
            </button>
          )}
          {admin && installed && agent.shared && agent.canInstall && (
            <button type="button" className="settings-choice" disabled={running} onClick={onRemove}>
              {t("settings.agentsHost.remove")}
            </button>
          )}
        </div>
      </div>
      {running && (
        <div className="agent-progress" role="progressbar" aria-label={t("settings.agentsHost.working")}>
          <i />
        </div>
      )}
    </div>
  );
}

function HostAgentsBlock() {
  const { language } = useI18n();
  const confirm = useConfirmDialog();
  const user = useAuthUser();
  const admin = user?.role === "admin";
  const host = useHost(WEB_HOST_ID);
  const online = host?.status === "online";
  const loggedInState = useHostState(WEB_HOST_ID).defaultLoggedIn;
  const [report, setReport] = useState<HostAgentsReport | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [runs, setRuns] = useState<Record<string, Run>>({});
  const [signedIn, setSignedIn] = useState<Record<string, boolean>>({});
  const [authTarget, setAuthTarget] = useState<ProviderAuthTarget | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async (force: boolean) => {
    setChecking(true);
    setProblem(null);
    try {
      const next = await fetchHostAgents(WEB_HOST_ID, force);
      if (alive.current) setReport(next);
    } catch (e) {
      if (alive.current) setProblem(e instanceof Error && e.message !== "timeout" && e.message !== "offline" ? e.message : t("settings.agentsHost.loadFailed"));
    } finally {
      if (alive.current) setChecking(false);
    }
  }, []);
  useEffect(() => {
    if (online) void load(false);
  }, [online, load]);

  const setRun = (id: string, run: Run | null) =>
    setRuns((prev) => {
      const next = { ...prev };
      if (run) next[id] = run;
      else delete next[id];
      return next;
    });

  async function run(agent: HostAgentVersion, op: "install" | "uninstall") {
    setRun(agent.id, { running: true, line: "", error: null });
    const result = await runHostAgentOp(WEB_HOST_ID, op === "install" ? { kind: "install", id: agent.id } : { kind: "uninstall", id: agent.id }, (line) => {
      if (alive.current) setRuns((prev) => (prev[agent.id] ? { ...prev, [agent.id]: { ...prev[agent.id], line } } : prev));
    });
    if (!alive.current) return;
    if (result.report) setReport(result.report);
    if (result.ok) {
      setRun(agent.id, null);
      if (!result.report) void load(true);
    } else setRun(agent.id, { running: false, line: "", error: result.error && result.error !== "offline" ? result.error : t("settings.agentsHost.opFailed") });
  }

  async function remove(agent: HostAgentVersion) {
    const ok = await confirm({
      title: t("settings.agentsHost.remove"),
      message: t("settings.agentsHost.removeConfirm", { agent: cliName(agent.id) }),
      confirmLabel: t("settings.agentsHost.remove"),
      danger: true,
    });
    if (ok) void run(agent, "uninstall");
  }

  async function pickDefault(id: string) {
    try {
      setAuth(await patchMe({ defaultAgent: id }), getAuth().host);
    } catch (e) {
      if (!(e instanceof AuthError)) setProblem(t("settings.agentsHost.loadFailed"));
    }
  }

  const agents = report?.agents ?? [];
  const installedAgents = agents.filter((a) => a.installed && isAgentCli(a.id));
  const available = agents.filter((a) => hasUpdate(a) && a.canUpdate).length;
  const summary = checking
    ? t("agentUpdates.summary.checking")
    : problem
      ? problem
      : !report
        ? t("agentUpdates.summary.never")
        : report.offline
          ? t("agentUpdates.summary.offline")
          : available === 0
            ? t("settings.agentsHost.summary.ok")
            : t(available === 1 ? "settings.agentsHost.summary.one" : "settings.agentsHost.summary.many", { n: available });

  return (
    <>
      <SettingsGroup id="agentsHost" title={t("settings.agentsHost.title")} desc={admin ? t("settings.agentsHost.desc.admin") : t("settings.agentsHost.desc.user")}>
        <SettingRow id="agentsHostRefresh" label={t("settings.agentsHost.refresh.label")} desc={summary}>
          <button type="button" className="settings-choice" disabled={checking || !online} onClick={() => void load(true)}>
            {checking ? t("agentUpdates.checking") : t("agentUpdates.check")}
          </button>
        </SettingRow>
        {agents
          .filter((a) => !a.wsl)
          .map((a) => (
            <AgentHostRow
              key={a.id}
              agent={a}
              run={runs[a.id]}
              admin={admin}
              loggedIn={a.id in signedIn ? signedIn[a.id] : loggedInState && a.id in loggedInState ? !!(loggedInState as Record<string, boolean | undefined>)[a.id] : undefined}
              onInstall={() => void run(a, "install")}
              onRemove={() => void remove(a)}
              onSignIn={() => isAgentCli(a.id) && setAuthTarget({ cli: a.id, profile: null, profileName: t("agents.profile.default") })}
            />
          ))}
        {!admin && agents.length > 0 && <div className="settings-field-hint">{t("settings.agentsHost.adminHint")}</div>}
      </SettingsGroup>

      {installedAgents.length > 0 && (
        <SettingsGroup title={t("settings.agentsHost.defaultTitle")}>
          <SettingRow id="agentsHostDefault" label={t("account.agent.label")} desc={t("account.agent.desc")} stacked>
            <div className="settings-choice-row">
              {installedAgents.map((a) => (
                <button key={a.id} type="button" className={"settings-choice" + (user?.defaultAgent === a.id ? " is-active" : "")} onClick={() => void pickDefault(a.id)}>
                  {cliName(a.id)}
                </button>
              ))}
            </div>
          </SettingRow>
        </SettingsGroup>
      )}

      {authTarget &&
        createPortal(
          <Suspense fallback={null}>
            <ProviderAuthDialog
              key={authTarget.cli}
              target={authTarget}
              transport={transport}
              remote
              language={language === "it" ? "it" : "en"}
              onClose={() => setAuthTarget(null)}
              onSuccess={(state) => {
                if (state.authenticated) setSignedIn((prev) => ({ ...prev, [state.cli]: true }));
              }}
              onOpenUrl={(url) => {
                window.open(url, "_blank", "noopener,noreferrer");
              }}
            />
          </Suspense>,
          document.body,
        )}
    </>
  );
}

/** Settings > Agents on the Docker web build: the agents installed on the server, their sign-in for this user and (admin) install/update/remove. Shows nothing when the host has no shared install. */
export function HostAgentsSection() {
  const host = useHost(WEB_HOST_ID);
  if (!host?.caps.includes("agentAdmin")) return null;
  return <HostAgentsBlock />;
}
