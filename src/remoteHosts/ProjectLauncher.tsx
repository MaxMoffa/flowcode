import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t, useI18n } from "../i18n";
import { useRelativeTime } from "../newtab/useRelativeTime";
import { patchMe } from "../web/auth/authApi";
import { getAuth, setAuth, useAuthUser } from "../web/auth/authStore";
import { isWeb } from "../web/isWeb";
import { agentsForCaps, startOnHost } from "./remoteNewTabSource";
import { hostRequest } from "./hostRequest";
import { AgentPicker } from "./AgentPicker";
import { primaryAction } from "./hostAgentStates";
import { HostSignIn } from "./HostSignIn";
import { launcherFolderOf, setLauncherFolder } from "./launcherFolder";
import { useHostAgentStates } from "./useHostAgentStates";
import { useHostHome } from "./useHostHome";
import { fetchHostAgents, hostProviderAuthTransport, runHostAgentOp } from "../settings/hostAgents";
import { remoteFsBackend } from "./remoteFs";
import { remoteGitBackend } from "./remoteGit";
import { hostHasFolderFirst, useHost } from "./remoteHosts";
import { changeCount, cloneCommand, filterProjects, homeRelative, lastChatOf, projectsRoot, typedPath, validFolderName, PROJECTS_DIR } from "./launcherHelpers";
import type { HistoryEntries } from "../agents/historyRows";
import type { AgentCli } from "../../shared/agentRegistry";
import { cliName } from "../agents/cliInfo";
import { useOpenContextMenu } from "../context-menu/ContextMenuContext";
import { openProjectMove } from "./projectMove";
import "../settings/settings-page.css";
import "./project-launcher.css";
import "./project-move.css";

/** Whether a host gets the folder-first new tab: the web build (one Docker host with accounts), or a host that reports accounts. */
export function useFolderFirst(hostId: string): boolean {
  useHost(hostId);
  return hostHasFolderFirst(hostId);
}

interface Project {
  name: string;
  path: string;
  /** Undefined while loading, null when there is none. */
  last?: { title: string | null; at: number } | null;
  git?: { branch: string | null; changes: number } | null;
}

/** The project folders of `root`, then (a few at a time) each one's last chat and git state. */
function useProjects(hostId: string, home: string | null) {
  const root = home ? projectsRoot(home) : null;
  const host = useHost(hostId);
  const caps = host?.caps;
  const link = host?.link ?? 0;
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [version, setVersion] = useState(0);
  /** Why the folders could not be read; null when they were. */
  const [error, setError] = useState<string | null>(null);
  /** `~/progetti` is not made yet. */
  const [absent, setAbsent] = useState(false);

  useEffect(() => {
    if (!root || !home || host?.status !== "online") return;
    let live = true;
    const fs = remoteFsBackend(hostId, caps ?? []);
    const git = remoteGitBackend(hostId);
    const canHistory = !!caps?.includes("history");
    const canGit = !!caps?.includes("git");

    void (async () => {
      let folders: Project[];
      let missing = false;
      try {
        folders = (await fs.readDir(root, false)).filter((e) => e.is_dir).map((e) => ({ name: e.name, path: e.path }));
      } catch (e) {
        // `~/progetti` not made yet is an empty home; anything else is an error to show, not "no projects".
        missing = await fs.readDir(home, false).then((all) => !all.some((x) => x.is_dir && x.name === PROJECTS_DIR), () => false);
        if (!missing) {
          if (live) setError(e instanceof Error ? e.message : String(e));
          return;
        }
        folders = [];
      }
      if (!live) return;
      setError(null);
      setAbsent(missing);
      setProjects(folders);

      const detail = async (p: Project): Promise<Partial<Project>> => {
        const out: Partial<Project> = {};
        if (canHistory) {
          try {
            const m = await hostRequest(hostId, "history", (requestId) => ({ t: "history", requestId, cwd: p.path }), 20_000);
            const r = m.result;
            const entries: HistoryEntries = {
              claude: (r?.claude ?? []) as HistoryEntries["claude"],
              codex: (r?.codex ?? []) as HistoryEntries["codex"],
              vibe: (r?.vibe ?? []) as HistoryEntries["vibe"],
              opencode: (r?.opencode ?? []) as HistoryEntries["opencode"],
              cline: (r?.cline ?? []) as HistoryEntries["cline"],
            };
            out.last = lastChatOf(entries, p.path);
          } catch {
            out.last = null;
          }
        }
        if (canGit) {
          try {
            const top = await git.toplevel(p.path);
            if (top) {
              const status = await git.status(top);
              out.git = { branch: status.branch, changes: changeCount(status) };
            } else out.git = null;
          } catch {
            out.git = null;
          }
        }
        return out;
      };

      // Three at a time: a big home must not queue behind a hundred requests.
      const queue = [...folders];
      const worker = async () => {
        for (let p = queue.shift(); p && live; p = queue.shift()) {
          const extra = await detail(p);
          if (!live) return;
          setProjects((prev) => prev && prev.map((x) => (x.path === p.path ? { ...x, ...extra } : x)));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    })();
    return () => {
      live = false;
    };
  }, [hostId, home, root, host?.status, link, caps, version]);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const retry = useCallback(() => {
    setError(null);
    setProjects(null);
    refresh();
  }, [refresh]);
  return { projects, error, absent, refresh, retry };
}

type Mode = null | "folder" | "clone";

/** The new tab and the empty workspace of a host with accounts (variant A1): pick a project folder, then open a chat with
 * the agent on the chip (the user's default one to start with), or a terminal. Shown in the workspace when no tab is open and in the "Nuova scheda" tab; the ghost tab that
 * `startOnHost` makes replaces that tab while the new one opens. */
export function ProjectLauncher({ hostId }: { hostId: string; variant?: "page" }) {
  useI18n();
  const host = useHost(hostId);
  // The web build knows its one signed-in user; the desktop app takes it from what each host said in `ready`.
  const authUser = useAuthUser();
  const user = authUser ?? host?.user ?? null;
  const caps = useMemo(() => host?.caps ?? [], [host?.caps]);
  const home = useHostHome(hostId);
  const root = home ? projectsRoot(home) : null;
  const { projects, error, absent, refresh, retry } = useProjects(hostId, home);
  const relative = useRelativeTime();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(() => launcherFolderOf(hostId));
  const [mode, setMode] = useState<Mode>(null);
  const [field, setField] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const openMenu = useOpenContextMenu();

  const shown = useMemo(() => filterProjects(projects ?? [], query), [projects, query]);
  const typed = home ? typedPath(query, home) : null;
  // With no projects yet, a chat or a terminal starts in the projects folder itself.
  const target = typed ?? (projects?.length === 0 ? root : projects ? selected : null);

  const offered = useMemo(() => agentsForCaps(caps), [caps]);
  const [picked, setPicked] = useState<AgentCli | null>(null);
  const { states, chosen, report, setReport } = useHostAgentStates(hostId, offered, picked, user?.defaultAgent);
  const admin = user?.role === "admin";
  const versionOf = (cli: AgentCli) => report?.agents.find((a) => !a.wsl && a.id === cli);
  const installable = (cli: AgentCli) => admin && !!versionOf(cli)?.canInstall;
  const action = chosen ? primaryAction(chosen, offered, states, installable(chosen)) : null;
  // Missing agents nobody can install are left out.
  const listed = offered.filter((cli) => states[cli] !== "missing" || versionOf(cli)?.canInstall);

  const [installing, setInstalling] = useState<{ cli: AgentCli; line: string } | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<{ cli: AgentCli; path: string | null } | null>(null);
  const launching = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // The side panel shows the selected project while no tab is in front (the home itself while `~/progetti` is not there).
  useEffect(() => {
    const folder = projects?.length === 0 ? (absent ? home : root) : projects ? selected : null;
    if (folder) setLauncherFolder(hostId, folder);
  }, [hostId, projects, selected, absent, home, root]);

  // The first card is the one Enter opens until the person picks another.
  useEffect(() => {
    if (!selected && shown[0]) setSelected(shown[0].path);
    else if (selected && projects && !projects.some((p) => p.path === selected)) setSelected(shown[0]?.path ?? null);
  }, [projects, shown, selected]);

  // "/" jumps to the search field, as in the mockup.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Back on the tab: folders may have been made from a terminal meanwhile.
  useEffect(() => {
    const on = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, [refresh]);

  /** Asks the host for the tab, making `~/progetti` first when it is the folder asked for. */
  async function launch(path: string, cli?: AgentCli) {
    if (launching.current) return;
    launching.current = true;
    try {
      if (path === root && home && projects?.length === 0) await remoteFsBackend(hostId, caps).create(home, PROJECTS_DIR, "dir").catch(() => {});
      if (alive.current) startOnHost(hostId, caps, { cwd: path, agent: cli });
    } finally {
      launching.current = false;
    }
  }

  /** Installs `cli`, asks for the sign-in if it has none, then opens a chat in `path` (when one is given). */
  async function install(cli: AgentCli, path: string | null) {
    if (installing) return;
    setInstalling({ cli, line: "" });
    setInstallError(null);
    const result = await runHostAgentOp(hostId, { kind: "install", id: cli }, (line) => {
      if (alive.current) setInstalling({ cli, line });
    });
    if (!alive.current) return;
    const next = result.report ?? (result.ok ? await fetchHostAgents(hostId, true).catch(() => null) : null);
    if (!alive.current) return;
    if (next) setReport(next);
    if (!result.ok) {
      setInstalling(null);
      setInstallError(result.error && result.error !== "offline" ? result.error : t("settings.agentsHost.opFailed"));
      return;
    }
    // A host that cannot tell is not held up: the chat says so itself if it needs the sign-in.
    const signedIn = await hostProviderAuthTransport(hostId)({ op: "status", cli, profile: null }).then((s) => s.authenticated, () => true);
    if (!alive.current) return;
    setInstalling(null);
    if (!signedIn) setSignIn({ cli, path });
    else if (path) void launch(path, cli);
  }

  /** The main button, Enter and a double click on a project. */
  function openChat(path: string | null = target) {
    if (!path || !chosen || !action || installing) return;
    if (action.kind === "open") void launch(path, chosen);
    else if (action.kind === "signin") setSignIn({ cli: chosen, path });
    else if (action.kind === "install") void install(chosen, path);
    else if (action.kind === "use") setPicked(action.agent);
  }

  function openTerminal(path: string | null = target) {
    if (path) void launch(path);
  }

  async function makeDefault() {
    if (!chosen) return;
    try {
      setAuth(await patchMe({ defaultAgent: chosen }), getAuth().host);
    } catch {
      setInstallError(t("launcher.agent.defaultFailed"));
    }
  }

  async function submitMode() {
    if (!root || !home || busy) return;
    setProblem(null);
    if (mode === "clone") {
      if (!field.trim()) return;
      startOnHost(hostId, caps, { cwd: root, command: cloneCommand(field) });
      return;
    }
    if (!validFolderName(field)) {
      setProblem(t("launcher.new.invalid"));
      return;
    }
    setBusy(true);
    try {
      const fs = remoteFsBackend(hostId, caps);
      // The very first folder also makes `~/progetti`.
      if (projects?.length === 0) await fs.create(home, PROJECTS_DIR, "dir").catch(() => {});
      await fs.create(root, field.trim(), "dir");
      setMode(null);
      setField("");
      setSelected(`${root}/${field.trim()}`);
      refresh();
    } catch {
      setProblem(t("launcher.new.failed"));
    } finally {
      setBusy(false);
    }
  }

  function onGridKey(e: KeyboardEvent) {
    const i = shown.findIndex((p) => p.path === selected);
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : e.key === "ArrowDown" ? 3 : e.key === "ArrowUp" ? -3 : 0;
    if (!step || shown.length === 0) return;
    e.preventDefault();
    const next = Math.min(shown.length - 1, Math.max(0, (i < 0 ? 0 : i) + step));
    setSelected(shown[next].path);
  }

  const loaded = projects !== null;
  const empty = loaded && projects.length === 0 && mode === null;
  const why = !chosen || !action || action.kind === "open"
    ? null
    : action.kind === "signin"
      ? t("launcher.why.signin", { agent: cliName(chosen) })
      : action.kind === "install"
        ? t("launcher.why.install", { agent: cliName(chosen) })
        : t(versionOf(chosen)?.canInstall ? "launcher.why.askAdmin" : "launcher.why.fixed", { agent: cliName(chosen) });
  const primaryLabel = action?.kind === "signin"
    ? t("launcher.signInOpen")
    : action?.kind === "install"
      ? t("launcher.installOpen")
      : action?.kind === "use"
        ? t("launcher.useAgent", { agent: cliName(action.agent) })
        : `${t("launcher.openChat")} ↵`;
  const name = user?.display ?? "";
  const crumb = target && home ? homeRelative(target, home) : home ? homeRelative(root ?? "", home) : "";

  const body = (
    <div className="pl">
      <h1 className="pl-title">{name ? t("launcher.title", { name }) : t("launcher.titleAnon")}</h1>
      <div className="pl-sub">
        {t("launcher.subtitle")} <span className="pl-crumb">{home ? homeRelative(root ?? "", home) : "~/" + PROJECTS_DIR}</span>
      </div>

      {error !== null ? (
        <div className="pl-empty" role="alert">
          <b>{t("launcher.readFailed")}</b>
          <span className="pl-sub">{error}</span>
          <div className="pl-empty-actions">
            <button type="button" className="settings-choice is-primary" onClick={retry}>
              {t("launcher.retry")}
            </button>
          </div>
        </div>
      ) : empty ? (
        <div className="pl-empty">
          <b>{t("launcher.empty.title")}</b>
          <span className="pl-sub">{t("launcher.empty.hint")}</span>
          <div className="pl-empty-actions">
            <button type="button" className="settings-choice is-primary" onClick={() => setMode("folder")}>
              ＋ {t("launcher.new.folder")}
            </button>
            <button type="button" className="settings-choice" onClick={() => setMode("clone")}>
              {t("launcher.new.clone")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <label className="pl-search">
            <span aria-hidden="true">⌕</span>
            <input
              ref={searchRef}
              value={query}
              placeholder={t("launcher.search")}
              aria-label={t("launcher.search")}
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  openChat();
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") onGridKey(e);
              }}
            />
            <kbd>/</kbd>
          </label>
          {typed && <div className="pl-typed">{t("launcher.typed", { path: typed })}</div>}
          <div className="pl-grid" role="listbox" aria-label={t("launcher.subtitle")} onKeyDown={onGridKey}>
            {!loaded && <div className="pl-loading">{t("launcher.loading")}</div>}
            {shown.map((p) => (
              <div key={p.path} className="pl-card-wrap">
              <button
                type="button"
                role="option"
                aria-selected={p.path === selected}
                className={"pl-card" + (p.path === selected ? " is-selected" : "")}
                onClick={() => {
                  setSelected(p.path);
                  setQuery((q) => (typedPath(q, home ?? "") ? "" : q));
                }}
                onDoubleClick={() => openChat(p.path)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    openChat(p.path);
                  }
                }}
              >
                <span className="pl-card-name">
                  <i className="pl-folder" aria-hidden="true" />
                  <span className="pl-card-label">{p.name}</span>
                </span>
                <span className="pl-card-line">{p.last === undefined ? "…" : p.last ? [p.last.title, relative(p.last.at)].filter(Boolean).join(" · ") : t("launcher.neverOpened")}</span>
                {p.git !== undefined && <span className="pl-card-line">{p.git ? [p.git.branch ?? t("launcher.detached"), p.git.changes > 0 ? t("launcher.changes", { n: p.git.changes }) : ""].filter(Boolean).join(" · ") : t("launcher.noGit")}</span>}
              </button>
              {!isWeb && (
                <button
                  type="button"
                  className="pl-card-more"
                  aria-label={t("projectMove.menu")}
                  title={t("projectMove.menu")}
                  onClick={(e) => openMenu(e, [{ label: t("projectMove.menu"), disabled: !caps.includes("projectMove"), onSelect: () => openProjectMove({ source: hostId, path: p.path }) }])}
                >
                  ⋯
                </button>
              )}
              </div>
            ))}
            {loaded && (
              <button type="button" className="pl-card is-new" onClick={() => setMode((m) => (m ? null : "folder"))}>
                <span>＋ {t("launcher.new.folder")}</span>
                <span className="pl-card-line">{t("launcher.new.orClone")}</span>
              </button>
            )}
          </div>
        </>
      )}

      {mode && (
        <form
          className="pl-new"
          onSubmit={(e) => {
            e.preventDefault();
            void submitMode();
          }}
        >
          <div className="pl-new-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mode === "folder"} className={"settings-choice" + (mode === "folder" ? " is-active" : "")} onClick={() => { setMode("folder"); setProblem(null); }}>
              {t("launcher.new.folder")}
            </button>
            <button type="button" role="tab" aria-selected={mode === "clone"} className={"settings-choice" + (mode === "clone" ? " is-active" : "")} onClick={() => { setMode("clone"); setProblem(null); }}>
              {t("launcher.new.clone")}
            </button>
          </div>
          <input
            className="settings-text-input"
            value={field}
            autoFocus
            spellCheck={false}
            placeholder={mode === "folder" ? t("launcher.new.namePlaceholder") : "https://github.com/…"}
            aria-label={mode === "folder" ? t("launcher.new.namePlaceholder") : t("launcher.new.clone")}
            onChange={(e) => setField(e.target.value)}
          />
          <button type="submit" className="settings-choice is-primary" disabled={busy || !field.trim()}>
            {mode === "folder" ? t("launcher.new.create") : t("launcher.new.cloneGo")}
          </button>
          <button type="button" className="settings-choice" onClick={() => { setMode(null); setField(""); setProblem(null); }}>
            {t("common.cancel")}
          </button>
          {problem && (
            <span className="settings-field-hint is-error" role="alert">
              {problem}
            </span>
          )}
          {mode === "clone" && <span className="settings-field-hint">{t("launcher.new.cloneHint")}</span>}
        </form>
      )}

      <div className="pl-go">
        <span className="pl-crumb pl-go-path" title={target ?? undefined}>{crumb}</span>
        <span className="pl-sp" />
        <button type="button" className="settings-choice" disabled={!target} onClick={() => openTerminal()}>
          ⌨ {t("launcher.terminal")}
        </button>
        {chosen && (
          <AgentPicker
            chosen={chosen}
            agents={listed}
            states={states}
            canInstall={installable}
            disabled={!!installing}
            onPick={setPicked}
            onSignIn={(cli) => {
              setPicked(cli);
              setSignIn({ cli, path: null });
            }}
            onInstall={(cli) => {
              setPicked(cli);
              void install(cli, null);
            }}
            onMakeDefault={isWeb && chosen !== user?.defaultAgent ? () => void makeDefault() : undefined}
          />
        )}
        <button
          type="button"
          className="settings-choice is-primary"
          // Picking another agent needs no folder.
          disabled={!chosen || !!installing || action?.kind === "blocked" || (!target && action?.kind !== "use")}
          onClick={() => (action?.kind === "use" ? setPicked(action.agent) : openChat())}
        >
          {primaryLabel}
        </button>
      </div>
      {installing ? (
        <div className="pl-why" role="status">
          {t("launcher.installing", { agent: cliName(installing.cli) })} <span className="pl-crumb">{installing.line}</span>
        </div>
      ) : (
        why && (
          <div className="pl-why" role="status">
            {why}
            {action?.kind === "signin" && (
              <button type="button" className="pl-link" disabled={!target} onClick={() => target && void launch(target, chosen ?? undefined)}>
                {t("launcher.openAnyway")}
              </button>
            )}
          </div>
        )
      )}
      {installError && (
        <div className="settings-field-hint is-error" role="alert">
          {installError}
        </div>
      )}
      {signIn && (
        <HostSignIn
          key={signIn.cli}
          hostId={hostId}
          cli={signIn.cli}
          onClose={() => setSignIn(null)}
          onSignedIn={() => {
            const { path, cli } = signIn;
            if (!path) return;
            setSignIn(null);
            void launch(path, cli);
          }}
        />
      )}
    </div>
  );

  return <div className="pl-page">{body}</div>;
}
