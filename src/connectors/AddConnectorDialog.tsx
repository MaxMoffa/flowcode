import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useExitGhost } from "../hooks/useExitGhost";
import { useOutsideClose } from "../hooks/useOutsideClose";
import { useI18n } from "../i18n";
import "../dialog/modal.css";
import { CATALOG, splitCommand, type CatalogItem } from "./catalog";
import { equivalentOf, type Equivalent } from "./connectorCommands";
import {
  CONN_AGENTS,
  SCOPES_OK,
  addConnector,
  connectorFiles,
  type ConnAgent,
  type ConnEntry,
  type ConnProject,
  type ConnRef,
  type ConnScope,
  type ServerDef,
} from "./connectorsApi";
import { AgentDot, ConnLogo, EquivalentBox, Chip, ProfileDot, agentName, useEquivalentCtx, useProfileOptions } from "./connectorsUi";

export interface AddPreset {
  name: string;
  def: ServerDef;
  /** The source had env values or headers that are never read back: they must be typed again. */
  hadSecrets?: boolean;
}

export interface AddConnectorProps {
  /** The folder the chat or page is about; project and "only you" scopes apply to it. */
  project: string | null;
  projects: ConnProject[];
  entries: ConnEntry[];
  agent?: ConnAgent;
  profile?: string | null;
  /** The WSL distro the agent runs in: the entries are written to that distro's files. */
  wslDistro?: string | null;
  /** Start at "Collega" with this server (the ⋯ → "Aggiungi ad altri agenti"). */
  preset?: AddPreset;
  onClose: () => void;
  onDone?: (files: string[]) => void;
}

const NAME_RE = /^[A-Za-z0-9_-]+$/;

export function AddConnectorDialog({ project, projects, entries, agent, profile, wslDistro = null, preset, onClose, onDone }: AddConnectorProps) {
  const { t } = useI18n();
  const exitRef = useExitGhost<HTMLDivElement>();
  const profiles = useProfileOptions();
  const ctxOf = useEquivalentCtx();
  const panelRef = useRef<HTMLDivElement>(null);
  const inflight = useRef(false);
  // Escape closes only this dialog (the "+" menu it was opened from leaves it to us while it is open).
  useOutsideClose(true, [panelRef], onClose, { escape: true });

  const [step, setStep] = useState<1 | 2 | 3>(preset ? 2 : 1);
  const [pick, setPick] = useState<string | null>(preset ? "custom" : null);
  const item: CatalogItem | undefined = CATALOG.find((c) => c.id === pick);

  const [name, setName] = useState(preset?.name ?? "");
  const [kind, setKind] = useState<"remote" | "local">(preset?.def.kind ?? "remote");
  const [url, setUrl] = useState(preset?.def.url ?? "");
  const [cmdLine, setCmdLine] = useState(preset ? [preset.def.command ?? "", ...(preset.def.args ?? [])].join(" ").trim() : "");
  const [env, setEnv] = useState<[string, string][]>(preset?.def.env?.length ? preset.def.env : []);

  const [scope, setScope] = useState<ConnScope>("user");
  const [agents, setAgents] = useState<ConnAgent[]>(agent ? [agent] : ["claude"]);
  const [profs, setProfs] = useState<(string | null)[]>([profile ?? null]);
  const [targetProject, setTargetProject] = useState<string | null>(project ?? projects[0]?.path ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<string[]>([]);

  // The folders arrive after the dialog opens when the overview was still loading.
  useEffect(() => {
    if (!targetProject && projects[0]) setTargetProject(projects[0].path);
  }, [projects, targetProject]);
  useEffect(() => setError(null), [step]);

  function choose(id: string) {
    setPick(id);
    const c = CATALOG.find((x) => x.id === id);
    if (c) {
      setName(c.id);
      setKind(c.def.kind);
      setUrl(c.def.url ?? "");
      setCmdLine([c.def.command ?? "", ...(c.def.args ?? [])].join(" "));
      setEnv(c.def.env ?? []);
    } else {
      setName("");
      setKind("remote");
      setUrl("");
      setCmdLine("");
      setEnv([]);
    }
    setStep(2);
  }

  const def: ServerDef = useMemo(() => {
    if (kind === "remote") return { kind, url: url.trim() };
    const { command, args } = splitCommand(cmdLine);
    return { kind, command, args, env: env.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v] as [string, string]) };
  }, [kind, url, cmdLine, env]);

  const nameOk = NAME_RE.test(name.trim());
  const placeholderLeft = kind === "local" && !!item?.placeholder && cmdLine.includes(item.placeholder);
  const defOk = kind === "remote" ? /^https?:\/\/\S+$/.test(url.trim()) : !!splitCommand(cmdLine).command && (item?.auth !== "key" || !!env[0]?.[1]) && !placeholderLeft;
  const ready = nameOk && defOk;

  const allowed = SCOPES_OK[scope];
  const chosenAgents = agents.filter((a) => allowed.includes(a));
  const needsProject = scope !== "user";
  const targets: ConnRef[] = useMemo(() => {
    const n = name.trim();
    if (!n || (needsProject && !targetProject)) return [];
    if (scope === "project") {
      return chosenAgents.map((a) => ({ agent: a, scope, profile: null, wslDistro, project: targetProject, name: n }));
    }
    return chosenAgents.flatMap((a) => profs.map((p) => ({ agent: a, scope, profile: p, wslDistro, project: needsProject ? targetProject : null, name: n })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, scope, agents, profs, targetProject, wslDistro]);

  // The files the targets live in come from the backend, so the box shows the real paths.
  useEffect(() => {
    if (step !== 3 || targets.length === 0) {
      setFiles([]);
      return;
    }
    let live = true;
    connectorFiles(targets).then((f) => live && setFiles(f)).catch(() => live && setFiles([]));
    return () => {
      live = false;
    };
  }, [step, targets]);

  const equiv: Equivalent[] = useMemo(() => {
    if (files.length !== targets.length) return [];
    return targets.flatMap((tg, i) => equivalentOf("add", tg, def, files[i], ctxOf(tg.profile)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targets, files, def]);

  const projectInfo = projects.find((p) => p.path === targetProject);
  const codexProject = scope === "project" && chosenAgents.includes("codex");
  const has = (id: string) => [...new Set(entries.filter((e) => e.name === id).map((e) => agentName(e.agent)))];

  async function confirm() {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      const written = await addConnector(targets, def);
      onDone?.(written);
      onClose();
    } catch (e) {
      setError(String(e));
      inflight.current = false;
      setBusy(false);
    }
  }

  const toggle = <T,>(list: T[], v: T, set: (l: T[]) => void) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const scopeTitle = (s: ConnScope) =>
    s === "user" ? t("connectors.scope.user") : s === "project" ? t("connectors.scope.project", { project: projectInfo?.name ?? "…" }) : t("connectors.scope.local", { project: projectInfo?.name ?? "…" });

  const stp = (n: 1 | 2 | 3, label: string) => (
    <span className={"cn-step" + (step === n ? " is-on" : step > n ? " is-done" : "")}>
      <i>{step > n ? "✓" : n}</i>
      {label}
    </span>
  );

  return createPortal(
    <div className="modal-backdrop" ref={exitRef} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel cn-dialog" ref={panelRef} role="dialog" aria-modal="true" aria-label={t("connectors.add.title")}>
        <div className="cn-dialog-head">
          <h3>{t("connectors.add.title")}</h3>
          <button type="button" className="cn-x" aria-label={t("common.close")} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="cn-steps">
          {stp(1, t("connectors.add.step1"))}
          <span className="cn-step-line" />
          {stp(2, t("connectors.add.step2"))}
          <span className="cn-step-line" />
          {stp(3, t("connectors.add.step3"))}
        </div>

        <div className="cn-dialog-body">
          {step === 1 && (
            <div className="cn-catalog">
              {CATALOG.map((c) => {
                const there = has(c.id);
                return (
                  <button key={c.id} type="button" className="cn-card" onClick={() => choose(c.id)}>
                    <ConnLogo name={c.id} />
                    <span className="cn-card-text">
                      <b>{c.name}</b>
                      <small>{t(c.note)}</small>
                      <span className="cn-tags">
                        <span className="cn-tag">{t(`connectors.auth.${c.auth}` as const)}</span>
                        {there.length > 0 && <span className="cn-tag is-ok">{t("connectors.add.alreadyIn", { agents: there.join(", ") })}</span>}
                      </span>
                    </span>
                  </button>
                );
              })}
              <button type="button" className="cn-card is-custom" onClick={() => choose("custom")}>
                <span className="cn-logo is-plain">+</span>
                <span className="cn-card-text">
                  <b>{t("connectors.add.custom")}</b>
                  <small>{t("connectors.add.customDesc")}</small>
                </span>
              </button>
            </div>
          )}

          {step === 2 && (
            <div className="cn-form">
              <h4 className="cn-form-title">
                <ConnLogo name={name || item?.id || "?"} size={24} />
                {item?.name ?? (name || t("connectors.add.custom"))}
              </h4>
              {preset?.hadSecrets && <div className="cn-note is-warn">{t("connectors.add.hadSecrets")}</div>}
              {!item && (
                <div className="cn-row2">
                  <label className="cn-field">
                    <span>{t("connectors.add.name")}</span>
                    <input className="settings-text-input cn-mono" value={name} placeholder={t("connectors.add.namePlaceholder")} onChange={(e) => setName(e.target.value)} autoFocus />
                    {name && !nameOk && <small className="cn-err">{t("connectors.add.nameHint")}</small>}
                  </label>
                  <div className="cn-field">
                    <span>{t("connectors.add.type")}</span>
                    <div className="settings-segmented" role="radiogroup">
                      {(["remote", "local"] as const).map((k) => (
                        <button key={k} type="button" role="radio" aria-checked={kind === k} className={"settings-segmented-option" + (kind === k ? " is-active" : "")} onClick={() => setKind(k)}>
                          {t(k === "remote" ? "connectors.add.typeRemote" : "connectors.add.typeLocal")}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
              {kind === "remote" ? (
                <label className="cn-field">
                  <span>{item ? t("connectors.add.address") : t("connectors.add.url")}</span>
                  <input className="settings-text-input cn-mono" value={url} readOnly={!!item} placeholder="https://mcp.example.com/mcp" onChange={(e) => setUrl(e.target.value)} />
                </label>
              ) : (
                <label className="cn-field">
                  <span>{t("connectors.add.command")}</span>
                  <input className="settings-text-input cn-mono" value={cmdLine} placeholder="npx -y @acme/mcp-server" onChange={(e) => setCmdLine(e.target.value)} />
                  {placeholderLeft && <small className="cn-err">{t("connectors.add.placeholderHint")}</small>}
                </label>
              )}
              {item?.auth === "browser" && <div className="cn-note">{t("connectors.add.browserAuth", { name: item.name })}</div>}
              {kind === "local" && item?.auth === "key" && item.envKey && (
                <label className="cn-field">
                  <span className="cn-mono">{item.envKey}</span>
                  <input
                    className="settings-text-input cn-mono"
                    type="password"
                    value={env[0]?.[1] ?? ""}
                    placeholder="••••••••"
                    onChange={(e) => setEnv([[item.envKey!, e.target.value]])}
                  />
                  <small>{t("connectors.add.keyNote")}</small>
                </label>
              )}
              {kind === "local" && !item?.envKey && (
                <div className="cn-field">
                  <span>{t("connectors.add.env")}</span>
                  {env.map(([k, v], i) => (
                    <div className="cn-envrow" key={i}>
                      <input className="settings-text-input cn-mono" value={k} placeholder="ACME_TOKEN" onChange={(e) => setEnv(env.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} />
                      <input className="settings-text-input cn-mono" type="password" value={v} placeholder="••••••••" onChange={(e) => setEnv(env.map((r, j) => (j === i ? [r[0], e.target.value] : r)))} />
                      <button type="button" className="cn-x" aria-label={t("common.delete")} onClick={() => setEnv(env.filter((_, j) => j !== i))}>
                        ×
                      </button>
                    </div>
                  ))}
                  <button type="button" className="cn-link" onClick={() => setEnv([...env, ["", ""]])}>
                    {t("connectors.add.addEnv")}
                  </button>
                </div>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="cn-form">
              <div className="cn-h5">{t("connectors.add.where")}</div>
              {(["user", "project", "local"] as const).map((s) => {
                const disabled = s !== "user" && !targetProject;
                return (
                  <button key={s} type="button" disabled={disabled} className={"cn-preset" + (scope === s ? " is-on" : "")} onClick={() => setScope(s)}>
                    <span className="cn-radio" />
                    <span>
                      <b>{scopeTitle(s)}</b>
                      <small>{t(`connectors.scope.${s}.desc` as const)}</small>
                    </span>
                  </button>
                );
              })}
              {needsProject && (
                <label className="cn-field">
                  <span>{t("connectors.add.folder")}</span>
                  <select className="settings-text-input cn-mono" value={targetProject ?? ""} onChange={(e) => setTargetProject(e.target.value || null)}>
                    {projects.map((p) => (
                      <option key={p.path} value={p.path}>
                        {p.name} — {p.path}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="cn-h5">{t("connectors.add.agents")}</div>
              <div className="cn-chips">
                {CONN_AGENTS.map((a) => {
                  const can = allowed.includes(a);
                  return (
                    <Chip key={a} on={agents.includes(a) && can} disabled={!can} title={can ? undefined : t("connectors.add.noScope", { agent: agentName(a) })} onClick={() => toggle(agents, a, setAgents)}>
                      <AgentDot agent={a} />
                      {agentName(a)}
                    </Chip>
                  );
                })}
              </div>
              {scope === "project" ? (
                <p className="cn-snote">{t("connectors.add.projectAllProfiles")}</p>
              ) : (
                <>
                  <div className="cn-h5">{t("connectors.add.profiles")}</div>
                  <div className="cn-chips">
                    {profiles.map((p) => (
                      <Chip key={p.id ?? "default"} on={profs.includes(p.id)} onClick={() => toggle(profs, p.id, setProfs)}>
                        <ProfileDot color={p.color} />
                        {p.name}
                        {p.id === (profile ?? null) ? ` · ${t("connectors.add.thisOne")}` : ""}
                      </Chip>
                    ))}
                  </div>
                  <p className="cn-snote">{t("connectors.add.eachProfile")}</p>
                </>
              )}
              {codexProject && (
                <div className="cn-note is-warn">
                  {t("connectors.add.codexTrust")}
                  {projectInfo?.codexTrust ? ` (${projectInfo.codexTrust})` : ""}
                </div>
              )}
              {targets.length === 0 ? <div className="cn-note is-warn">{t("connectors.add.pickOne")}</div> : equiv.length > 0 && <EquivalentBox items={equiv} />}
            </div>
          )}
          {error && <div className="cn-note is-error">{error}</div>}
        </div>

        <div className="cn-dialog-foot">
          <span className="cn-hint">{step === 1 ? t("connectors.add.hint1") : step === 3 ? t("connectors.add.hint3") : ""}</span>
          {step === 1 && (
            <button type="button" className="cn-btn" onClick={onClose}>
              {t("common.cancel")}
            </button>
          )}
          {step === 2 && (
            <>
              <button type="button" className="cn-btn" onClick={() => (preset ? onClose() : setStep(1))}>
                {preset ? t("common.cancel") : t("connectors.back")}
              </button>
              <button type="button" className="cn-btn is-primary" disabled={!ready} onClick={() => setStep(3)}>
                {t("connectors.next")}
              </button>
            </>
          )}
          {step === 3 && (
            <>
              <button type="button" className="cn-btn" onClick={() => setStep(2)}>
                {t("connectors.back")}
              </button>
              <button type="button" className="cn-btn is-primary" disabled={targets.length === 0 || busy} onClick={() => void confirm()}>
                {t("connectors.add.confirm")}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

