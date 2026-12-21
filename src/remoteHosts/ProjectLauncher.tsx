import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { t, useI18n } from "../i18n";
import { useRelativeTime } from "../newtab/useRelativeTime";
import { useAuthUser } from "../web/auth/authStore";
import { isWeb } from "../web/isWeb";
import { agentsForCaps, startOnHost } from "./remoteNewTabSource";
import { hostRequest } from "./hostRequest";
import { remoteFsBackend } from "./remoteFs";
import { remoteGitBackend } from "./remoteGit";
import { hostHasFolderFirst, useHost } from "./remoteHosts";
import { changeCount, cloneCommand, filterProjects, homeRelative, lastChatOf, projectsRoot, typedPath, validFolderName, PROJECTS_DIR } from "./launcherHelpers";
import type { HistoryEntries } from "../agents/historyRows";
import { isAgentCli, type AgentCli } from "../../shared/agentRegistry";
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

/** The folder everything is relative to: the signed-in user's home on the web, the host's first root otherwise. */
function useHome(hostId: string): string | null {
  const authUser = useAuthUser();
  const host = useHost(hostId);
  const user = authUser ?? host?.user ?? null;
  const [home, setHome] = useState<string | null>(null);
  const online = host?.status === "online";
  useEffect(() => {
    if (user?.home || !online) return;
    let live = true;
    hostRequest(hostId, "fs", (requestId) => ({ t: "fs", requestId, request: { op: "roots" } }), 15_000).then(
      (m) => live && m.response?.kind === "roots" && setHome(m.response.roots[0]?.path ?? null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hostId, online, user?.home]);
  return user?.home ?? home;
}

/** The project folders of `root`, then (a few at a time) each one's last chat and git state. */
function useProjects(hostId: string, root: string | null) {
  const host = useHost(hostId);
  const caps = host?.caps;
  const link = host?.link ?? 0;
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!root || host?.status !== "online") return;
    let live = true;
    const fs = remoteFsBackend(hostId, caps ?? []);
    const git = remoteGitBackend(hostId);
    const canHistory = !!caps?.includes("history");
    const canGit = !!caps?.includes("git");

    void (async () => {
      let folders: Project[];
      try {
        folders = (await fs.readDir(root, false)).filter((e) => e.is_dir).map((e) => ({ name: e.name, path: e.path }));
      } catch {
        // `~/progetti` not made yet: an empty home.
        folders = [];
      }
      if (!live) return;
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
  }, [hostId, root, host?.status, link, caps, version]);

  return { projects, refresh: useCallback(() => setVersion((v) => v + 1), []) };
}

type Mode = null | "folder" | "clone";

/** The new tab and the empty workspace of a host with accounts (variant A1): pick a project folder, then open a chat with
 * the user's default agent, or a terminal. Shown in the workspace when no tab is open and in the "Nuova scheda" tab; the ghost tab that
 * `startOnHost` makes replaces that tab while the new one opens. */
export function ProjectLauncher({ hostId }: { hostId: string; variant?: "page" }) {
  useI18n();
  const host = useHost(hostId);
  // The web build knows its one signed-in user; the desktop app takes it from what each host said in `ready`.
  const authUser = useAuthUser();
  const user = authUser ?? host?.user ?? null;
  const caps = useMemo(() => host?.caps ?? [], [host?.caps]);
  const home = useHome(hostId);
  const root = home ? projectsRoot(home) : null;
  const { projects, refresh } = useProjects(hostId, root);
  const relative = useRelativeTime();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(null);
  const [field, setField] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const openMenu = useOpenContextMenu();

  const shown = useMemo(() => filterProjects(projects ?? [], query), [projects, query]);
  const typed = home ? typedPath(query, home) : null;
  const target = typed ?? selected;

  // The user's own default agent; failing that, the first agent the host offers.
  const agent: AgentCli | null = useMemo(() => {
    if (user?.defaultAgent && isAgentCli(user.defaultAgent)) return user.defaultAgent;
    return agentsForCaps(caps)[0] ?? null;
  }, [user?.defaultAgent, caps]);

  // One `agentversions` per mount: is the default agent installed on the server? (Hosts without a shared install never answer.)
  const [installedAgents, setInstalledAgents] = useState<ReadonlySet<string> | null>(null);
  const canAgentAdmin = caps.includes("agentAdmin");
  const online = host?.status === "online";
  useEffect(() => {
    if (!canAgentAdmin || !online) return;
    let live = true;
    hostRequest(hostId, "agentversions", (requestId) => ({ t: "agentversions", requestId }), 20_000).then(
      (m) => live && setInstalledAgents(new Set(m.agents.filter((a) => !a.wsl && a.installed).map((a) => a.id))),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hostId, canAgentAdmin, online]);
  const agentMissing = !!agent && !!installedAgents && !installedAgents.has(agent);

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

  function openChat(path: string | null = target) {
    if (!path || agentMissing) return;
    startOnHost(hostId, caps, { cwd: path, agent: agent ?? undefined });
  }

  function openTerminal(path: string | null = target) {
    if (!path) return;
    startOnHost(hostId, caps, { cwd: path });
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
  const name = user?.display ?? "";
  const crumb = target && home ? homeRelative(target, home) : home ? homeRelative(root ?? "", home) : "";

  const body = (
    <div className="pl">
      <h1 className="pl-title">{name ? t("launcher.title", { name }) : t("launcher.titleAnon")}</h1>
      <div className="pl-sub">
        {t("launcher.subtitle")} <span className="pl-crumb">{home ? homeRelative(root ?? "", home) : "~/" + PROJECTS_DIR}</span>
      </div>

      {empty ? (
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
            {/* TODO: no host command uploads files into a home yet (`/upload` only feeds a chat). */}
            <button type="button" className="settings-choice" disabled title={t("launcher.empty.uploadSoon")}>
              {t("launcher.empty.upload")}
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
        <button type="button" className="settings-choice is-primary" disabled={!target || !agent || agentMissing} onClick={() => openChat()}>
          {t("launcher.openChat")} ↵
        </button>
      </div>
      {agentMissing && agent && (
        <div className="settings-field-hint" role="status">
          {t("launcher.agentMissing", { agent: cliName(agent) })}
        </div>
      )}
    </div>
  );

  return <div className="pl-page">{body}</div>;
}
