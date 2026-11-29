import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { useFavorites } from "../favorites/favoritesContext";
import { listRecentTerminals, subscribeRecentTerminals } from "../newtab/recentTerminals";
import { AddConnectorDialog, type AddPreset } from "./AddConnectorDialog";
import { RemoveConnectorDialog } from "./RemoveConnectorDialog";
import { splitCommand } from "./catalog";
import { loginHint } from "./connectorCommands";
import {
  openConnectorFile,
  refOf,
  requestConnectorsView,
  samePath,
  setConnectorEnabled,
  shortFile,
  useConnectors,
  useConnectorsViewTarget,
  whatOf,
  type ConnEntry,
  type ConnProject,
} from "./connectorsApi";
import { AgentTag, ConnLogo, ConnSwitch, Chip, ProfileDot, RowMenu, agentName, useProfileOptions, type ProfileOption } from "./connectorsUi";

type Tab = "all" | "project" | "profile";
type Mode = "project" | "profile";

/** The server definition of an entry, as far as it can be read back: secrets and url queries are never returned, so they must be retyped. */
function presetOf(e: ConnEntry): AddPreset {
  if (e.kind === "remote") return { name: e.name, def: { kind: "remote", url: e.target }, hadSecrets: e.secrets };
  const { command, args } = splitCommand(e.target);
  return { name: e.name, def: { kind: "local", command, args }, hadSecrets: e.secrets };
}

const projectName = (p: string | null) => (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? "";

export function ConnectorsSettings() {
  const { t } = useI18n();
  const favorites = useFavorites();
  const favList = useSyncExternalStore(favorites.subscribe, favorites.list);
  const recents = useSyncExternalStore(subscribeRecentTerminals, listRecentTerminals);
  const extra = useMemo(() => [...new Set([...favList.map((f) => f.path), ...recents.map((r) => r.cwd)])], [favList, recents]);
  const { overview, error, loading } = useConnectors(extra);
  const profiles = useProfileOptions();

  const [tab, setTab] = useState<Tab>("all");
  const [openProject, setOpenProject] = useState<string | null>(null);
  const [openProfile, setOpenProfile] = useState<ProfileOption | null>(null);
  const [wprof, setWprof] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ preset?: AddPreset } | null>(null);
  const [removing, setRemoving] = useState<ConnEntry[] | null>(null);
  const [saved, setSaved] = useState<string[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loginFor, setLoginFor] = useState<string | null>(null);

  const target = useConnectorsViewTarget();
  useEffect(() => {
    if (!target) return;
    setTab(target.tab);
    setOpenProject(target.tab === "project" ? target.project ?? null : null);
    setOpenProfile(null);
    requestConnectorsView(null);
  }, [target]);

  const entries = overview?.entries ?? [];
  const projects = overview?.projects ?? [];
  const nameOfProfile = (id: string | null) => profiles.find((p) => p.id === id)?.name ?? "";

  const where = (e: ConnEntry) =>
    e.scope === "user" ? t("connectors.where.global") : e.scope === "project" ? t("connectors.where.shared", { project: projectName(e.project) }) : t("connectors.where.mine", { project: projectName(e.project) });

  async function toggle(e: ConnEntry, on: boolean, project: string | null) {
    setFailure(null);
    try {
      const files = await setConnectorEnabled(refOf(e), e.agent === "claude" ? project : null, on);
      setSaved(files);
    } catch (err) {
      setFailure(String(err));
    }
  }

  function entryRow(e: ConnEntry, mode: Mode, project: string | null): ReactNode {
    let control: ReactNode = null;
    let note: ReactNode = whatOf(e);
    const offHere = !e.enabled || (!!project && e.disabledIn.some((p) => samePath(p, project)));
    if (e.needsLogin) {
      control = (
        <button type="button" className="cn-btn is-small is-primary" onClick={() => setLoginFor(loginFor === e.id ? null : e.id)}>
          {t("connectors.login")}
        </button>
      );
      note = <span className="cn-warn">{t("connectors.needsLogin")}</span>;
    } else if (mode === "project" && e.agent !== "claude" && e.scope === "user") {
      control = <ConnSwitch on={e.enabled} locked label={e.name} title={t("connectors.lockedSwitch", { agent: agentName(e.agent) })} />;
      note = e.enabled ? whatOf(e) : t("connectors.offEverywhere");
    } else if (mode === "profile" && e.agent === "claude") {
      note = `${whatOf(e)} · ${t("connectors.claudeNoGlobal")}`;
    } else {
      const on = mode === "profile" ? e.enabled : !offHere;
      control = <ConnSwitch on={on} label={e.name} onChange={(next) => void toggle(e, next, project)} />;
      note = on ? whatOf(e) : !e.enabled ? t("connectors.offInFile") : t("connectors.offHere");
    }
    const hint = loginFor === e.id ? loginHint(e.agent, e.name) : null;
    return (
      <div key={e.id} className="cn-entry">
        <div className="cn-srow">
          <ConnLogo name={e.name} />
          <span className="cn-srow-text">
            <b>
              {e.name} <AgentTag agent={e.agent} />
            </b>
            <small>{note}</small>
          </span>
          {control}
          <RowMenu
            actions={[
              { label: t("connectors.menu.addOthers"), onSelect: () => setAdding({ preset: presetOf(e) }) },
              { label: t("connectors.menu.openFile", { file: shortFile(e.file) }), onSelect: () => void openConnectorFile(e.file) },
              { label: t("connectors.menu.remove"), danger: true, separatorBefore: true, onSelect: () => setRemoving(entries.filter((x) => x.name === e.name)) },
            ]}
          />
        </div>
        {hint && (
          <div className="cn-note">
            {hint.sh ? t("connectors.loginTerminal", { agent: agentName(e.agent) }) : t("connectors.loginChat", { agent: agentName(e.agent) })} <code>{hint.sh ?? hint.chat}</code>
          </div>
        )}
      </div>
    );
  }

  function fileGroup(title: string, list: ConnEntry[], mode: Mode, project: string | null): ReactNode {
    if (list.length === 0) return null;
    const files = [...new Set(list.map((e) => e.file))];
    return (
      <>
        <div className="cn-h5">{title}</div>
        <div className="cn-list">
          {files.map((f) => (
            <div key={f}>
              <div className="cn-fhead">
                <code>{f}</code>
              </div>
              {list.filter((e) => e.file === f).map((e) => entryRow(e, mode, project))}
            </div>
          ))}
        </div>
      </>
    );
  }

  const mini = (list: ConnEntry[]) =>
    [...new Map(list.map((e) => [e.name, e])).values()].slice(0, 8).map((e) => <ConnLogo key={e.name} name={e.name} size={18} />);

  let main: ReactNode;
  if (!overview) {
    main = <div className="cn-empty">{error ?? t("common.loading")}</div>;
  } else if (tab === "project") {
    const info: ConnProject | undefined = projects.find((p) => p.path === openProject);
    if (!info) {
      main = (
        <>
          <div className="cn-list">
            {projects.map((p) => {
              const inside = entries.filter((e) => e.scope !== "user" && e.project && samePath(e.project, p.path));
              return (
                <button key={p.path} type="button" className="cn-srow is-nav" onClick={() => setOpenProject(p.path)}>
                  <span className="cn-folder">📁</span>
                  <span className="cn-srow-text">
                    <b>{p.name}</b>
                    <small>{p.path}</small>
                    <span className="cn-mini">
                      {inside.length ? (
                        <>
                          {mini(inside)}
                          <span>{t("connectors.inProject", { n: inside.length })}</span>
                        </>
                      ) : (
                        <span>{t("connectors.noneOwn")}</span>
                      )}
                      <span>· {t("connectors.plusGlobal")}</span>
                    </span>
                  </span>
                  <span className="cn-chev">›</span>
                </button>
              );
            })}
            {projects.length === 0 && <div className="cn-empty">{t("connectors.noProjects")}</div>}
          </div>
          <p className="cn-snote">{t("connectors.projectsSource")}</p>
        </>
      );
    } else {
      const shared = entries.filter((e) => e.scope === "project" && e.project && samePath(e.project, info.path));
      const mine = entries.filter((e) => e.scope === "local" && e.project && samePath(e.project, info.path) && e.profile === wprof);
      const glob = entries.filter((e) => e.scope === "user" && e.profile === wprof);
      main = (
        <>
          <button type="button" className="cn-crumb" onClick={() => setOpenProject(null)}>
            ‹ {t("connectors.projects")}
          </button>
          <div className="cn-dh">
            <span className="cn-folder">📁</span>
            <div>
              <h3>{info.name}</h3>
              <small>{info.path}</small>
            </div>
            <span className="cn-chips cn-dh-chips">
              {profiles.map((p) => (
                <Chip key={p.id ?? "default"} on={wprof === p.id} onClick={() => setWprof(p.id)}>
                  <ProfileDot color={p.color} />
                  {p.name}
                </Chip>
              ))}
            </span>
          </div>
          {fileGroup(t("connectors.group.shared"), shared, "project", info.path)}
          {fileGroup(t("connectors.group.mine"), mine, "project", info.path)}
          {fileGroup(t("connectors.group.profileGlobal", { profile: nameOfProfile(wprof) }), glob, "project", info.path)}
          {!shared.length && !mine.length && !glob.length && <div className="cn-empty">{t("connectors.none")}</div>}
          <p className="cn-snote">{t("connectors.projectNote")}</p>
        </>
      );
    }
  } else if (tab === "profile") {
    if (!openProfile) {
      main = (
        <>
          <div className="cn-list">
            {profiles.map((p) => {
              const glob = entries.filter((e) => e.scope === "user" && e.profile === p.id);
              return (
                <button key={p.id ?? "default"} type="button" className="cn-srow is-nav" onClick={() => setOpenProfile(p)}>
                  <span className="cn-logo is-round" style={{ background: p.color }}>
                    {p.name[0]}
                  </span>
                  <span className="cn-srow-text">
                    <b>{p.name}</b>
                    <span className="cn-mini">
                      {mini(glob)}
                      <span>{t("connectors.globals", { n: glob.length })}</span>
                    </span>
                  </span>
                  <span className="cn-chev">›</span>
                </button>
              );
            })}
          </div>
          <p className="cn-snote">{t("connectors.profilesNote")}</p>
        </>
      );
    } else {
      const glob = entries.filter((e) => e.scope === "user" && e.profile === openProfile.id);
      main = (
        <>
          <button type="button" className="cn-crumb" onClick={() => setOpenProfile(null)}>
            ‹ {t("connectors.profiles")}
          </button>
          <div className="cn-dh">
            <span className="cn-logo is-round" style={{ background: openProfile.color }}>
              {openProfile.name[0]}
            </span>
            <div>
              <h3>{openProfile.name}</h3>
            </div>
          </div>
          {(["claude", "codex", "opencode", "cline"] as const).map((a) => fileGroup(agentName(a), glob.filter((e) => e.agent === a), "profile", null))}
          {glob.length === 0 && <div className="cn-empty">{t("connectors.noneGlobal")}</div>}
          <p className="cn-snote">{t("connectors.profileNote", { profile: openProfile.name })}</p>
        </>
      );
    }
  } else {
    const names = [...new Set(entries.map((e) => e.name))];
    main = (
      <>
        <div className="cn-list">
          {names.map((n) => {
            const list = entries.filter((e) => e.name === n);
            const login = list.find((e) => e.needsLogin);
            const text = list
              .map((e) => `${agentName(e.agent)} · ${where(e)}${e.profile ? ` · ${nameOfProfile(e.profile)}` : ""}${!e.enabled ? ` (${t("connectors.off")})` : ""}`)
              .join(" — ");
            return (
              <div key={n} className="cn-entry">
                <div className="cn-srow">
                  <ConnLogo name={n} />
                  <span className="cn-srow-text">
                    <b>
                      {n} {login && <span className="cn-warn">{t("connectors.needsLogin")}</span>}
                    </b>
                    <small>{text}</small>
                  </span>
                  {login && (
                    <button type="button" className="cn-btn is-small is-primary" onClick={() => setLoginFor(loginFor === login.id ? null : login.id)}>
                      {t("connectors.login")}
                    </button>
                  )}
                  <RowMenu
                    actions={[
                      { label: t("connectors.menu.addOthers"), onSelect: () => setAdding({ preset: presetOf(list[0]) }) },
                      { label: t("connectors.menu.openFile", { file: shortFile(list[0].file) }), onSelect: () => void openConnectorFile(list[0].file) },
                      { label: t("connectors.menu.remove"), danger: true, separatorBefore: true, onSelect: () => setRemoving(list) },
                    ]}
                  />
                </div>
                {login && loginFor === login.id && (
                  <div className="cn-note">
                    {loginHint(login.agent, login.name).sh ? t("connectors.loginTerminal", { agent: agentName(login.agent) }) : t("connectors.loginChat", { agent: agentName(login.agent) })}{" "}
                    <code>{loginHint(login.agent, login.name).sh ?? loginHint(login.agent, login.name).chat}</code>
                  </div>
                )}
              </div>
            );
          })}
          {names.length === 0 && <div className="cn-empty">{loading ? t("common.loading") : t("connectors.none")}</div>}
        </div>
        <p className="cn-snote">{t("connectors.allNote")}</p>
      </>
    );
  }

  return (
    <div className="cn-page">
      <div className="cn-page-head">
        <span />
        <button type="button" className="cn-btn is-primary" onClick={() => setAdding({})}>
          + {t("connectors.add")}
        </button>
      </div>
      <div className="cn-tabs" role="tablist">
        {(["all", "project", "profile"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            className={tab === k ? "is-on" : ""}
            onClick={() => {
              setTab(k);
              setOpenProject(null);
              setOpenProfile(null);
            }}
          >
            {t(k === "all" ? "connectors.tab.all" : k === "project" ? "connectors.tab.project" : "connectors.tab.profile")}
          </button>
        ))}
      </div>
      {failure && <div className="cn-note is-error">{failure}</div>}
      {error && overview && <div className="cn-note is-error">{error}</div>}
      {main}
      {saved && saved.length > 0 && <div className="cn-note">{t("connectors.saved", { file: saved.map(shortFile).join(", ") })}</div>}
      {adding && (
        <AddConnectorDialog
          project={tab === "project" ? openProject : null}
          projects={projects}
          entries={entries}
          profile={tab === "project" ? wprof : openProfile?.id ?? null}
          preset={adding.preset}
          onClose={() => setAdding(null)}
          onDone={setSaved}
        />
      )}
      {removing && <RemoveConnectorDialog entries={removing} onClose={() => setRemoving(null)} onDone={setSaved} />}
    </div>
  );
}
