import { useState, type ReactNode } from "react";
import { ACP_ADAPTERS, agentKey, hasUpdate, type AgentRun, type AgentVersion, type AgentVersionsReport } from "../agents/agentUpdates";
import { useAgentUpdates } from "../agents/useAgentUpdates";
import { cliName } from "../agents/cliInfo";
import { openUrlInPreview } from "../browser/browserStore";
import { agentCliIcon } from "../plugins/icons";
import { t, type MessageKey } from "../i18n";
import { SettingRow, SettingsGroup, Switch } from "./SettingsControls";
import "./agent-updates.css";

type Updates = ReturnType<typeof useAgentUpdates>;

function CommandCode({ command }: { command: string }) {
  return (
    <span className="settings-row-status">
      <code className="agent-cmd">{command}</code>
    </span>
  );
}

function AgentRow({ agent, updates, mode }: { agent: AgentVersion; updates: Updates; mode: "installed" | "missing" }) {
  const key = agentKey(agent);
  const run: AgentRun | undefined = updates.runs[key];
  const [newsOpen, setNewsOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const source = t(`agentUpdates.source.${agent.source}` as MessageKey);
  const chats = agent.wsl ? 0 : (updates.activity.chats[agent.id] ?? 0);
  const copy = () => {
    if (!agent.command) return;
    void navigator.clipboard.writeText(agent.command).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  let pill: ReactNode = null;
  let desc: ReactNode = null;
  let ctrl: ReactNode = null;
  let progress = false;
  const phase = run?.phase;
  const latest = agent.latest ?? "";
  const copyButton = (
    <button type="button" className="settings-choice" onClick={copy}>
      {copied ? t("agentUpdates.copied") : t("agentUpdates.copy")}
    </button>
  );

  if (mode === "missing") {
    pill = <span className="settings-pill agent-pill-mute">{t("agentUpdates.pill.missing")}</span>;
    desc = (
      <>
        {t("agentUpdates.missing")}
        {agent.command && <CommandCode command={agent.command} />}
      </>
    );
    ctrl = agent.command ? copyButton : null;
  } else if (phase === "running") {
    pill = <span className="settings-pill agent-pill-run">{t("agentUpdates.pill.running")}</span>;
    const last = run?.lines[run.lines.length - 1];
    desc = (
      <>
        {t("agentUpdates.changed", { from: agent.installed ?? "", to: latest, source })}
        {last && <span className="settings-row-status agent-mono">{last}</span>}
      </>
    );
    ctrl = (
      <button type="button" className="settings-choice" disabled>
        {t("agentUpdates.pill.running")}
      </button>
    );
    progress = true;
  } else if (phase === "done") {
    pill = <span className="settings-pill agent-pill-ok">{t("agentUpdates.pill.done")}</span>;
    const from = run?.from ?? "";
    desc = (
      <>
        {t("agentUpdates.changed", { from, to: agent.installed ?? "", source })}
        {chats > 0 && (
          <span className="settings-row-status">
            {t(chats === 1 ? "agentUpdates.chatsStay.one" : "agentUpdates.chatsStay.many", { n: chats, version: from })}
          </span>
        )}
      </>
    );
  } else if (phase === "error") {
    pill = <span className="settings-pill agent-pill-err">{t("agentUpdates.pill.failed")}</span>;
    const raw = run?.error ?? "";
    const permission = raw.startsWith("permission:");
    const text = raw.startsWith("in-use:")
      ? t("agentUpdates.error.inUse", { agent: cliName(agent.id) })
      : permission
      ? t("agentUpdates.error.permission")
      : raw === "busy"
        ? t("agentUpdates.error.busy")
        : raw.replace(/^unchanged:\s*/, "");
    desc = (
      <>
        {text}
        {permission && agent.command && <CommandCode command={agent.command} />}
        {logOpen && <div className="agent-log agent-mono">{(run?.lines ?? []).join("\n") || raw}</div>}
      </>
    );
    ctrl = (
      <div className="agent-row-btns">
        <button type="button" className="settings-choice" onClick={() => setLogOpen((v) => !v)}>
          {logOpen ? t("agentUpdates.log.hide") : t("agentUpdates.log")}
        </button>
        <button type="button" className="settings-choice is-primary" onClick={() => void updates.update(agent)}>
          {t("agentUpdates.retry")}
        </button>
      </div>
    );
  } else if (hasUpdate(agent) && !agent.canUpdate) {
    pill = <span className="settings-pill is-warn">{t("agentUpdates.pill.available", { version: latest })}</span>;
    desc = (
      <>
        {t("agentUpdates.installedManaged", { version: agent.installed ?? "", source })}
        {agent.command && <CommandCode command={agent.command} />}
      </>
    );
    ctrl = agent.command ? copyButton : null;
  } else if (hasUpdate(agent)) {
    pill = <span className="settings-pill is-warn">{t("agentUpdates.pill.available", { version: latest })}</span>;
    const news = agent.news.slice(0, 3);
    const shown = newsOpen ? news : news.slice(0, 1);
    desc = (
      <>
        {t("agentUpdates.installed", { version: agent.installed ?? "", source })}
        {chats > 0 && ` · ${t(chats === 1 ? "agentUpdates.chatsOpen.one" : "agentUpdates.chatsOpen.many", { n: chats })}`}
        {shown.length > 0 && (
          <ul className="agent-news">
            {shown.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        )}
        {(news.length > 1 || agent.notesUrl) && (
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
      </>
    );
    ctrl = (
      <button type="button" className="settings-choice is-primary" onClick={() => void updates.update(agent)}>
        {t("agentUpdates.update", { version: latest })}
      </button>
    );
  } else {
    pill = agent.latest ? <span className="settings-pill agent-pill-ok">{t("agentUpdates.pill.done")}</span> : null;
    desc = t("agentUpdates.current", { version: agent.installed ?? "", source });
  }

  return (
    <div className={"settings-row agent-row" + (mode === "missing" ? " is-dim" : "")}>
      <div className="settings-row-text">
        <div className="settings-row-label agent-label">
          <span className="agent-ico">{agentCliIcon(agent.id)}</span>
          {cliName(agent.id)}
          {pill}
        </div>
        <div className="settings-row-desc agent-desc">{desc}</div>
      </div>
      {ctrl && <div className="settings-row-control">{ctrl}</div>}
      {progress && (
        <div className="agent-progress" role="progressbar" aria-label={t("agentUpdates.pill.running")}>
          <i />
        </div>
      )}
    </div>
  );
}

/** "last checked 14 min ago", from the report's time. */
function agoText(checkedAtMs: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - checkedAtMs) / 60_000));
  if (minutes < 1) return t("agentUpdates.ago.now");
  if (minutes < 60) return t("agentUpdates.ago.minutes", { n: minutes });
  if (minutes < 60 * 24) return t("agentUpdates.ago.hours", { n: Math.floor(minutes / 60) });
  return t("agentUpdates.ago.days", { n: Math.floor(minutes / 60 / 24) });
}

function summaryText(report: AgentVersionsReport | null, checking: boolean, count: number): string {
  if (checking) return t("agentUpdates.summary.checking");
  if (!report) return t("agentUpdates.summary.never");
  if (report.offline) return t("agentUpdates.summary.offline");
  const ago = agoText(report.checkedAtMs, Date.now());
  if (count === 0) return t("agentUpdates.summary.upToDate", { ago });
  return t(count === 1 ? "agentUpdates.summary.available.one" : "agentUpdates.summary.available.many", { n: count, ago });
}

/** Settings > Agents: installed vs latest version of each agent CLI, and the update controls. */
export function AgentUpdatesSection({ onOff }: { onOff: [string, string] }) {
  const updates = useAgentUpdates();
  const { report, checking, available, pending } = updates;
  const agents = report?.agents ?? [];
  const host = agents.filter((a) => !a.wsl && a.installed);
  const missing = agents.filter((a) => !a.wsl && !a.installed);
  const wsl = agents.filter((a) => a.wsl && a.installed);
  const distro = wsl.find((a) => a.wslDistro)?.wslDistro ?? "WSL";
  return (
    <>
      <SettingsGroup id="versions" title={t("settings.group.versions")} desc={t("settings.group.versions.desc")}>
        <SettingRow id="agentUpdates" label={t("agentUpdates.row.label")} desc={summaryText(report, checking, available.length)}>
          <div className="agent-row-btns">
            <button type="button" className="settings-choice" disabled={checking} onClick={() => void updates.check(true)}>
              {checking ? t("agentUpdates.checking") : t("agentUpdates.check")}
            </button>
            {pending.length > 1 && (
              <button type="button" className="settings-choice is-primary" onClick={() => void updates.updateAll()}>
                {t("agentUpdates.updateAll", { n: pending.length })}
              </button>
            )}
          </div>
        </SettingRow>
        {host.map((a) => (
          <AgentRow key={agentKey(a)} agent={a} updates={updates} mode="installed" />
        ))}
      </SettingsGroup>

      {wsl.length > 0 && (
        <SettingsGroup title={t("settings.group.versionsWsl", { distro })}>
          {wsl.map((a) => (
            <AgentRow key={agentKey(a)} agent={a} updates={updates} mode="installed" />
          ))}
        </SettingsGroup>
      )}

      {missing.length > 0 && (
        <SettingsGroup title={t("settings.group.versionsMissing")}>
          {missing.map((a) => (
            <AgentRow key={agentKey(a)} agent={a} updates={updates} mode="missing" />
          ))}
        </SettingsGroup>
      )}

      <SettingsGroup title={t("settings.group.autoUpdate")}>
        <SettingRow id="agentAutoUpdate" label={t("agentUpdates.auto.label")} desc={t("agentUpdates.auto.desc")}>
          <Switch checked={updates.autoUpdate} onChange={updates.setAutoUpdate} label={t("agentUpdates.auto.label")} stateLabels={onOff} />
        </SettingRow>
        <SettingRow id="agentUpdateBadge" label={t("agentUpdates.badge.label")} desc={t("agentUpdates.badge.desc")}>
          <Switch checked={updates.updateBadge} onChange={updates.setUpdateBadge} label={t("agentUpdates.badge.label")} stateLabels={onOff} />
        </SettingRow>
        <SettingRow
          id="agentAdapters"
          label={t("agentUpdates.adapters.label")}
          desc={
            <>
              {t("agentUpdates.adapters.desc")}
              <span className="settings-row-status agent-mono">{ACP_ADAPTERS}</span>
            </>
          }
        >
          {null}
        </SettingRow>
      </SettingsGroup>
    </>
  );
}
