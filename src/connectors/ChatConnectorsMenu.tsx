import { useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { basename } from "../lib/path";
import { baseProfileId } from "../profiles/profiles";
import { AddConnectorDialog } from "./AddConnectorDialog";
import { RemoveConnectorDialog } from "./RemoveConnectorDialog";
import {
  CONN_AGENTS,
  appliesTo,
  isOn,
  refOf,
  setConnectorEnabled,
  shortFile,
  useConnectors,
  whatOf,
  type ConnAgent,
  type ConnEntry,
  type ConnectorsViewTarget,
} from "./connectorsApi";
import { AgentDot, ConnLogo, ConnSwitch, LoginHint, ProblemText, ProfileDot, agentName, useProfileOptions } from "./connectorsUi";

export interface ChatConnectorsMenuProps {
  /** The chat's agent (`claude`, `codex`, ...). Agents without managed MCP config get a short note. */
  agent: string;
  /** The chat's folder. */
  cwd: string | null;
  /** The chat's profile id (null = default). */
  profileId: string | null;
  /** The WSL distro the chat runs in (its agent reads that distro's files), if any. */
  wslDistro?: string | null;
  /** Reopens the chat so the agent re-reads its files. */
  onReopen: () => void;
  /** Open Settings → Connettori (called after the page was told which tab/folder to show). */
  onOpenSettings: (target: ConnectorsViewTarget) => void;
}


/**
 * The body of the "+" menu's "Connettori ›" submenu: the connectors this chat's agent
 * loads (read from the agent's own files), switches, and the actions. Self-contained: the
 * host only places it inside its (opaque) submenu panel.
 */
export function ChatConnectorsMenu({ agent, cwd, profileId: profileRef, wslDistro = null, onReopen, onOpenSettings }: ChatConnectorsMenuProps) {
  const { t } = useI18n();
  // Connector files belong to the profile, not to one of its accounts.
  const profileId = baseProfileId(profileRef) ?? null;
  const profiles = useProfileOptions();
  const extra = useMemo(() => (cwd ? [cwd] : []), [cwd]);
  const { overview, error } = useConnectors(extra, wslDistro);
  const [saved, setSaved] = useState<string[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loginFor, setLoginFor] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<{ entries: ConnEntry[]; preselect: string[] } | null>(null);

  const known = (CONN_AGENTS as readonly string[]).includes(agent);
  const a = agent as ConnAgent;
  const profile = profiles.find((p) => p.id === profileId) ?? profiles[0];
  const here = known ? (overview?.entries ?? []).filter((e) => appliesTo(e, a, cwd, profileId)) : [];
  const project = basename(cwd ?? "");
  const active = 1 + here.filter((e) => isOn(e, cwd)).length;

  async function toggle(e: ConnEntry, on: boolean) {
    setFailure(null);
    try {
      setSaved(await setConnectorEnabled(refOf(e), a === "claude" ? cwd : null, on));
    } catch (err) {
      setFailure(String(err));
    }
  }

  /** Offers every place the server lives in; those that can't start are ticked, except files shared through the repository. */
  function askRemove(e: ConnEntry) {
    const entries = (overview?.entries ?? []).filter((x) => x.name === e.name);
    setRemoving({ entries, preselect: entries.filter((x) => x.id === e.id || (x.problem && x.scope !== "project")).map((x) => x.id) });
  }

  const row = (e: ConnEntry) => {
    const on = isOn(e, cwd);
    return (
      <div key={e.id}>
        <div className="cn-mrow">
          <ConnLogo name={e.name} size={26} />
          <span className="cn-mrow-text">
            <b>{e.name}</b>
            {e.needsLogin ? <small className="cn-warn">{t("connectors.needsLogin")}</small> : on ? e.problem ? <small className="cn-warn is-wrap"><ProblemText problem={e.problem} /></small> : <small>{whatOf(e)}</small> : <small className="cn-over">{!e.enabled ? t("connectors.offInFile") : t("connectors.offHere")}</small>}
          </span>
          {on && e.problem && (
            <button type="button" className="cn-link" onClick={() => askRemove(e)}>
              {t("connectors.menu.remove")}
            </button>
          )}
          {e.needsLogin ? (
            <button type="button" className="cn-link" onClick={() => setLoginFor(loginFor === e.id ? null : e.id)}>
              {t("connectors.login")}
            </button>
          ) : (
            <ConnSwitch on={on} label={e.name} onChange={(next) => void toggle(e, next)} />
          )}
        </div>
        {loginFor === e.id && <LoginHint agent={e.agent} name={e.name} menu />}
      </div>
    );
  };

  const group = (title: string, list: ConnEntry[]) =>
    list.length === 0 ? null : (
      <>
        <div className="cn-mgroup">
          {title}
          <span>{shortFile(list[0].file)}</span>
        </div>
        {list.map(row)}
      </>
    );

  const openSettings = (target: ConnectorsViewTarget) => onOpenSettings(target);

  if (!known) return <div className="cn-menu-body"><div className="cn-note is-menu">{t("connectors.menu.unsupported")}</div></div>;

  return (
    <div className="cn-menu-body" data-cn-menu>
      <div className="cn-mhead">
        <b>{t("connectors.menu.title", { agent: agentName(a) })}</b>
        <span className="cn-ctx">
          <AgentDot agent={a} />
          {project || "—"} · <ProfileDot color={profile.color} />
          {profile.name}
        </span>
        <span className="cn-count">{t("connectors.menu.active", { n: active })}</span>
      </div>
      <div className="cn-mrow">
        <ConnLogo name="Flowcode" size={26} />
        <span className="cn-mrow-text">
          <b>Flowcode</b>
          <small>{t("connectors.menu.builtin")}</small>
        </span>
        <span className="cn-lock" aria-label={t("connectors.menu.builtin")}>🔒</span>
      </div>
      {!overview && <div className="cn-note is-menu">{error ?? t("common.loading")}</div>}
      {group(t("connectors.group.allProjects"), here.filter((e) => e.scope === "user"))}
      {group(t("connectors.group.thisShared"), here.filter((e) => e.scope === "project"))}
      {group(t("connectors.group.thisMine"), here.filter((e) => e.scope === "local"))}
      {failure && <div className="cn-note is-error is-menu">{failure}</div>}
      {saved && saved.length > 0 && (
        <div className="cn-pend">
          <span>{t("connectors.menu.saved", { file: saved.map(shortFile).join(", "), agent: agentName(a) })}</span>
          <button type="button" className="cn-btn is-small is-primary" onClick={onReopen}>
            {t("connectors.menu.reopen")}
          </button>
        </div>
      )}
      <div className="cn-menu-sep" />
      <button type="button" className="cn-mitem" onClick={() => setAdding(true)}>
        + {t("connectors.menu.add")}
      </button>
      {cwd && (
        <button type="button" className="cn-mitem" onClick={() => openSettings({ tab: "project", project: cwd })}>
          {t("connectors.menu.ofProject", { project })}
        </button>
      )}
      <button type="button" className="cn-mitem" onClick={() => openSettings({ tab: "all" })}>
        {t("connectors.menu.all")}
      </button>
      {removing && <RemoveConnectorDialog entries={removing.entries} preselect={removing.preselect} onClose={() => setRemoving(null)} onDone={setSaved} />}
      {adding && (
        <AddConnectorDialog
          project={cwd}
          projects={overview?.projects ?? []}
          entries={overview?.entries ?? []}
          agent={a}
          profile={profileId}
          wslDistro={wslDistro}
          onClose={() => setAdding(false)}
          onDone={setSaved}
        />
      )}
    </div>
  );
}
