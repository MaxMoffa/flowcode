import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { useCalls } from "../calls/callStore";
import { MenuIcons } from "../context-menu/menuIcons";
import { createPortal } from "react-dom";
import { listShellOptions, shellOptionLabel, type ShellOption } from "./shellOptions";
import type { AppTab, PeerAccept } from "../tabs/types";
import { TAB_COLORS, groupAttention, type GroupAnchor, type TabColor, type TabGroup } from "../tabs/tabGroups";
import { defaultMessagesAccept, useAgentToolsSettings } from "../agents/agentToolsSettings";
import { FileTypeIcon } from "../sidebar/fileIcons";
import { useContextMenu, useOpenContextMenu, type ContextMenuItem } from "../context-menu/ContextMenuContext";
import { hibernateReasonKey, type HibernateCheck } from "../agents/hibernation";
import { t, translationsOf, useI18n } from "../i18n";
import { agentCliIcon } from "../plugins/icons";
import { wslDistroOfShell } from "./wslPath";
import type { TabAgent } from "../agents/agentSessions";
import { profileById, useProfiles, type ProfileInfo } from "../profiles/profiles";
import { ProfileSelect } from "../profiles/ProfileSelect";
import { ChangelogIcon, ChatIcon, GearIcon } from "../app/icons";
import { SWEEP_DASHES } from "../../shared/busySweep";
import { useTerminalSettings } from "./TerminalSettingsContext";
import { GroupChipBody, GroupMembers, groupChipTitle, useActiveTabSlide } from "./TabGroupParts";
import "./tabstrip.css";

interface TabStripProps {
  tabs: AppTab[];
  activeId: string;
  dirtyIds?: Set<string>;
  /** The agent CLI (Claude Code, Codex) running in a terminal tab, by tab
   * id - shown as its logo in place of the dot, with what it's doing. */
  agents?: Map<string, TabAgent>;
  /** Terminal tabs whose agent finished while nobody was looking - their
   * logo (or dot) turns green until the tab is seen. */
  doneIds?: ReadonlySet<string>;
  /** Terminal tab -> when its agent will be resumed (auto-resume). */
  resumeAt?: ReadonlyMap<string, number>;
  onCancelResume?: (tabId: string) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** Creates a new terminal tab - `shellId` (a `list_shell_options` id, from
   * the "+" button's own context menu) picks a specific shell instead of the
   * configured default. */
  /** `profileId`: undefined = automatic, null = the default profile on
   * purpose, a string = that profile on purpose. */
  onNew: (shellId?: string, profileId?: string | null) => void;
  onRename: (id: string, label: string) => void;
  /** Opens a second, independent copy of a tab - same cwd for a terminal,
   * same file for an editor. Not offered for the (singleton) settings tab. */
  onDuplicate: (id: string) => void;
  /** Mutes/unmutes a terminal tab's agent notifications. */
  onToggleNotifications: (id: string) => void;
  /** How a terminal or chat tab answers messages from other agents; undefined = the global default. */
  onPeerAccept?: (id: string, accept: PeerAccept | undefined) => void;
  /** Copies the agent-detection report of a terminal tab to the clipboard. */
  onAgentDiagnostics: (id: string) => void;
  /** Terminal tabs whose agent is hibernated ("asleep") or being woken ("waking"). */
  hibernated?: ReadonlyMap<string, "asleep" | "waking">;
  /** Asks whether a terminal tab's agent can be hibernated (null: the check failed). */
  onHibernateCheck?: (id: string) => Promise<HibernateCheck | null>;
  onHibernate?: (id: string, check: HibernateCheck) => void;
  onWake?: (id: string) => void;
  groups: TabGroup[];
  onSetColor: (id: string, color: TabColor | undefined) => void;
  /** Returns the new group's id. */
  onCreateGroup: (ids: string[]) => string;
  /** Appends the tab to the group's end. */
  onMoveToGroup: (id: string, groupId: string) => void;
  onUngroupTab: (id: string) => void;
  onUpdateGroup: (groupId: string, patch: { name?: string; color?: TabColor }) => void;
  /** Collapses/expands; the parent moves focus out of a group collapsing over the active tab. */
  onToggleGroup: (groupId: string) => void;
  /** "Separa gruppo": the tabs stay, the group goes. */
  onDissolveGroup: (groupId: string) => void;
  /** The parent confirms when `activeNames` (tabs with an agent at work) is not empty. */
  onCloseGroup: (groupId: string, activeNames: string[]) => void;
  onNewTabInGroup: (groupId: string) => void;
  /** A tab dragged along the strip: next to `targetId`, adopting `group`. */
  onMoveTab: (id: string, targetId: string, before: boolean, group: string | undefined) => void;
  /** A tab dragged past the last one: the very end, ungrouped. */
  onMoveTabToEnd: (id: string) => void;
  onMoveGroup: (groupId: string, anchor: GroupAnchor) => void;
  /** A new object asks the strip to open the name/colour editor of that group. */
  editGroupRequest?: { groupId: string; seq: number } | null;
  /** A tab dragged out of the strip and released - it goes to whatever is
   * under the cursor (another window, or a new one): see App.tsx's
   * `handleTabDragOut`. */
  onDragOut: (id: string) => void;
  /** Narrow windows: narrower tabs, so more of them fit. */
  compact?: boolean;
}

/** How far the pointer has to travel before a press on a tab becomes a drag
 * (below it, it's a plain click). */
const DRAG_THRESHOLD = 5;
/** How far above/below the strip the pointer can stray while still
 * reordering, before the tab counts as pulled out of it. */
const DETACH_MARGIN = 30;

interface TabDrag {
  /** A tab, or a group dragged by its chip (`id` is then the group's id; it never detaches). */
  kind: "tab" | "group";
  id: string;
  pointerId: number;
  startX: number;
  startY: number;
  dragging: boolean;
  /** Pulled out of the strip: dropping it now moves it out of this window. */
  detached: boolean;
  x: number;
  y: number;
}

// Tabs have a fixed CSS width: scrolling by a page is plain arithmetic - see
// tabstrip.css for the matching values.
const TAB_SLOT = 162; // 160px tab + 2px gap
const COMPACT_TAB_SLOT = 122; // 120px compact tab + 2px gap
/** Within this distance of the row's edge, dragging a tab scrolls it. */
const AUTOSCROLL_EDGE = 40;
/** Fastest auto-scroll speed while dragging, in px per frame. */
const AUTOSCROLL_MAX = 14;
/** Width of the row's faded edge under each scroll arrow (keep in sync with
 * --tab-fade-* in tabstrip.css): tabs scrolled into view clear it. */
const FADE_WIDTH = 48;

export function ChevronIcon({ direction }: { direction: "left" | "right" }) {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={direction === "left" ? "M15 6 9 12l6 6" : "M9 6l6 6-6 6"} />
    </svg>
  );
}

/** Whether a tab row can scroll each way: kept in sync on scroll, resize and whenever `content` changes. */
export function useRowOverflow(viewportRef: RefObject<HTMLElement | null>, content: unknown) {
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const update = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, [viewportRef]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [viewportRef, update]);

  // The row's content width changed.
  useEffect(update, [content, update]);
  return { canScrollLeft, canScrollRight };
}

/** Which sides of the row hide a tab whose agent is working (class
 * attn-busy): scrolled out of view, or under an arrow's faded edge. Kept in
 * sync on scroll and resize and whenever `busyKey` (the busy tab ids) changes. */
function useHiddenBusySides(viewportRef: RefObject<HTMLElement | null>, busyKey: string, enabled: boolean) {
  const [sides, setSides] = useState({ left: false, right: false });
  const update = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !enabled || !busyKey) {
      setSides((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const lo = el.scrollLeft + (el.scrollLeft > 1 ? FADE_WIDTH : 0);
    const hi = el.scrollLeft + el.clientWidth - (el.scrollLeft + el.clientWidth < el.scrollWidth - 1 ? FADE_WIDTH : 0);
    let left = false;
    let right = false;
    el.querySelectorAll<HTMLElement>(".term-tab.attn-busy, .term-tab-group-chip.attn-busy").forEach((tab) => {
      const centre = tab.offsetLeft + tab.offsetWidth / 2;
      if (centre < lo) left = true;
      else if (centre > hi) right = true;
    });
    setSides((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, [viewportRef, busyKey, enabled]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !enabled) return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [viewportRef, update, enabled]);

  useEffect(update, [update]);
  return sides;
}

/** The scroll arrows over a tab row's edges. Always mounted, over the tabs, so
 * they fade in and out instead of popping and shifting the row. */
export function TabScrollArrows({ canScrollLeft, canScrollRight, onScroll }: { canScrollLeft: boolean; canScrollRight: boolean; onScroll: (direction: -1 | 1) => void }) {
  return (
    <>
      <div className={"term-tab-fade is-left" + (canScrollLeft ? " is-visible" : "")} aria-hidden={!canScrollLeft}>
        <button type="button" className="term-tab-scroll" tabIndex={canScrollLeft ? 0 : -1} aria-label={t("tabs.scrollLeft")} onClick={() => onScroll(-1)}>
          <ChevronIcon direction="left" />
        </button>
      </div>
      <div className={"term-tab-fade is-right" + (canScrollRight ? " is-visible" : "")} aria-hidden={!canScrollRight}>
        <button type="button" className="term-tab-scroll" tabIndex={canScrollRight ? 0 : -1} aria-label={t("tabs.scrollRight")} onClick={() => onScroll(1)}>
          <ChevronIcon direction="right" />
        </button>
      </div>
    </>
  );
}

/** Shown on a terminal tab whose agent notifications are muted. */
function MutedIcon() {
  return (
    <svg
      className="term-tab-muted"
      viewBox="0 0 24 24"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      width="11"
      height="11"
      stroke="currentColor"
      fill="none"
      aria-label={t("tabs.notificationsMuted")}
    >
      <title>{t("tabs.notificationsMuted")}</title>
      <path d="M8.7 3A6 6 0 0 1 18 8c0 2.9.6 4.9 1.3 6.1M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14M10.3 21a1.9 1.9 0 0 0 3.4 0M2 2l20 20" />
    </svg>
  );
}

/** Shown on a terminal tab whose agent hit its usage limit and will be
 * resumed when it resets; a click gives that up. */
function ResumeBadge({ at, onCancel }: { at: number; onCancel: () => void }) {
  const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <button
      type="button"
      className="term-tab-resume"
      title={t("autoResume.badge.title", { time })}
      aria-label={t("autoResume.badge.title", { time })}
      // The tab starts a drag on pointer down and selects on click.
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onCancel();
      }}
    >
      <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="11" height="11" stroke="currentColor" fill="none" aria-hidden="true">
        <circle cx="12" cy="13" r="7" />
        <path d="M12 9.5V13l2.2 1.5M5 4 2.5 6.5M19 4l2.5 2.5" />
      </svg>
      {time}
    </button>
  );
}

/** Shown on a terminal tab whose agent is hibernated (a moon) or being woken. */
function HibernatedBadge({ waking }: { waking: boolean }) {
  const title = waking ? t("tabs.waking") : t("tabs.hibernated");
  return (
    <span className={"term-tab-hibernated" + (waking ? " is-waking" : "")} title={title} aria-label={title}>
      <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="11" height="11" stroke="currentColor" fill="none" aria-hidden="true">
        <path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z" />
      </svg>
    </span>
  );
}

function PromptIcon() {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="13" height="13" stroke="currentColor" fill="none">
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M7 9.5 10.5 12.5 7 15.5" />
      <line x1="12" y1="15.5" x2="16" y2="15.5" />
    </svg>
  );
}

/** Same terminal-box shape as PromptIcon, but a plain chevron with no
 * underscore bar - a deliberately small, brand-neutral difference from cmd's
 * own icon (this app draws no real shell logos) so PowerShell/pwsh rows
 * still read as visually distinct from the cmd row in the "+" button's
 * shell-picker menu. */
function ChevronBoxIcon() {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="13" height="13" stroke="currentColor" fill="none">
      <rect x="3" y="4.5" width="18" height="15" rx="2" />
      <path d="M8 9 13 12 8 15" />
    </svg>
  );
}

/** Generic "Linux" stand-in (an abstract penguin silhouette, not the Tux
 * artwork itself) for the WSL shell option. */
function PenguinIcon() {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" width="13" height="13" stroke="currentColor" fill="none">
      <path d="M12 3.5c-2.6 0-4.3 2-4.3 4.6 0 1.4.4 2.3.4 3.4 0 2-1.4 3.3-1.4 5.7 0 2 2.3 3.3 5.3 3.3s5.3-1.3 5.3-3.3c0-2.4-1.4-3.7-1.4-5.7 0-1.1.4-2 .4-3.4 0-2.6-1.7-4.6-4.3-4.6z" />
      <circle cx="10.2" cy="9.3" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="13.8" cy="9.3" r="0.9" fill="currentColor" stroke="none" />
      <path d="M10.5 17.5 9 20.5M13.5 17.5 15 20.5" />
    </svg>
  );
}

/** Icon for a `list_shell_options` row, used in the "+" button's own
 * shell-picker context menu (see TabStrip's onContextMenu handler below) -
 * `id` is the same id `pty_spawn`'s `shell` argument and `resolve_shell` in
 * pty.rs understand. */
export function shellOptionIcon(id: string) {
  if (id === "wsl") return <PenguinIcon />;
  if (id === "cmd") return <PromptIcon />;
  if (id === "powershell" || id === "pwsh") return <ChevronBoxIcon />;
  if (id === "system") return <GearIcon size={13} strokeWidth={1.8} />;
  // zsh/bash/sh (macOS/Linux builds) - same neutral prompt icon as cmd,
  // nothing platform-specific to tell them apart with.
  return <PromptIcon />;
}

/** A terminal tab running an agent CLI: its logo, which slowly turns and
 * pulses while the agent works. On a renamed tab (`renamed`) it's followed
 * by a "?" while it waits on the user: the CLIs show that state in the
 * title, which a custom name replaces. */
function agentAttention(agent: TabAgent | undefined, done: boolean): "waiting" | "busy" | "done" | "idle" {
  if (agent?.state === "waiting") return "waiting";
  if (agent?.state === "busy") return "busy";
  return done ? "done" : "idle";
}

function agentTabIcon(agent: TabAgent, renamed: boolean, done: boolean) {
  const title =
    agent.state === "busy" ? t("agents.status.busy") : agent.state === "waiting" ? t("agents.status.waiting") : undefined;
  // The logo itself carries the state: amber when it needs the user, blue
  // while it works, green once it finished unseen.
  const state = agentAttention(agent, done);
  return (
    <span className="term-tab-agent" title={title}>
      <span className={"term-tab-agent-logo is-" + state}>{agentCliIcon(agent.cli)}</span>
      {renamed && agent.state === "waiting" && <span className="term-tab-agent-question">?</span>}
    </span>
  );
}

/** A chat tab's status as the strip's agent attention: it needs the user
 * while it waits on a permission, it works while it is busy. */
function chatAttention(tab: AppTab): "waiting" | "busy" | "idle" {
  if (tab.kind !== "chat") return "idle";
  return tab.status === "waiting" ? "waiting" : tab.status === "busy" ? "busy" : "idle";
}

/** The account profile a terminal or chat tab runs under, if it still exists. */
function tabProfile(profiles: ReturnType<typeof useProfiles>, tab: AppTab): ProfileInfo | undefined {
  return tab.kind === "terminal" || tab.kind === "chat" ? profileById(profiles, tab.profileId) : undefined;
}

/** The "+" menu's profile row: a ProfileSelect that keeps its own pick (the
 * menu's items are a snapshot) and reports it for the shell rows below. */
/** `undefined` = automatic (what a plain click opens), `null` = the default profile on purpose. */
function NewTabProfileRow({ onChange }: { onChange: (id: string | null | undefined) => void }) {
  const { t } = useI18n();
  const [value, setValue] = useState<string | null | undefined>(undefined);
  return (
    <div className="context-menu-profile-row">
      <span>{t("agents.profile.label")}</span>
      <ProfileSelect
        allowAuto
        value={value}
        onChange={(id) => {
          setValue(id);
          onChange(id);
        }}
      />
    </div>
  );
}

/** The busy tab's arc, run round the outline at a constant speed (see tabstrip.css). */
export function BusySweep() {
  return (
    <svg className="term-tab-sweep" aria-hidden="true">
      {SWEEP_DASHES.map((d, i) => (
        <rect key={i} width="100%" height="100%" rx="9.25" pathLength="100" style={{ strokeDasharray: d.dasharray, opacity: d.opacity }} />
      ))}
    </svg>
  );
}

/** `profile`: the tab's account profile, shown as a small colored dot on the
 * corner of its icon. The dot sits on a wrapper of its own, not on the logo,
 * so it stays on the icon's corner whatever the agent is doing. */
function tabIcon(tab: AppTab, agent?: TabAgent, done = false, profile?: ProfileInfo) {
  if (tab.kind === "chat") {
    const icon = (
      <span className="term-tab-agent">
        <span className={"term-tab-agent-logo is-" + chatAttention(tab)}>
          {tab.delegate ? agentCliIcon(tab.agent) : <ChatIcon size={13} strokeWidth={1.8} />}
        </span>
      </span>
    );
    if (!profile) return icon;
    return (
      <span className="term-tab-profiled">
        {icon}
        <span className="term-tab-profile-badge" style={{ background: profile.color }} />
      </span>
    );
  }
  if (tab.kind === "terminal") {
    const icon = agent ? agentTabIcon(agent, !!tab.customLabel, done) : <span className={"term-tab-dot" + (done ? " is-done" : "")} />;
    if (!profile) return icon;
    return (
      <span className="term-tab-profiled">
        {icon}
        <span className="term-tab-profile-badge" style={{ background: profile.color }} />
      </span>
    );
  }
  if (tab.kind === "settings") return <GearIcon size={13} strokeWidth={1.8} />;
  if (tab.kind === "changelog" || tab.kind === "whatsNew") return <ChangelogIcon size={13} strokeWidth={1.8} />;
  return <FileTypeIcon name={tab.label} />;
}

/** The label shown for `tab`: a settings/changelog tab still carrying its
 * default name (in whichever language it was opened) is shown in the
 * current one. */
function tabDisplayLabel(tab: AppTab): string {
  if (tab.kind === "terminal" && tab.newTab) return t("newTab.title");
  if (tab.kind === "settings" && translationsOf("settings.title").includes(tab.label)) return t("settings.title");
  if (tab.kind === "changelog" && translationsOf("changelog.title").includes(tab.label)) return t("changelog.title");
  if (tab.kind === "whatsNew" && translationsOf("whatsNew.title").includes(tab.label)) return t("whatsNew.title");
  return tab.label;
}

function tabTitle(tab: AppTab, profile?: ProfileInfo): string {
  if (tab.kind === "terminal" || tab.kind === "chat") return profile ? `${tab.cwd}\n${t("tabs.profile", { name: profile.name })}` : tab.cwd;
  if (tab.kind === "editor" || tab.kind === "diff") return tab.path;
  return tabDisplayLabel(tab);
}

function colorVar(color: TabColor): string {
  return `var(--tab-color-${color})`;
}

export function ColorSwatch({ color }: { color: TabColor }) {
  return <span className="term-tab-color-swatch" style={{ background: colorVar(color) }} />;
}

/** The first row of a group's menu: its name and colour. Keeps its own copy of
 * both (the menu's items are a snapshot) and reports every change. */
export function GroupEditor({
  name,
  color,
  autoFocus,
  onChange,
  onActive,
}: {
  name: string;
  color: TabColor;
  autoFocus: boolean;
  onChange: (patch: { name?: string; color?: TabColor }) => void;
  /** Called while the editor is on screen: lets the chip show it is being edited. */
  onActive: () => () => void;
}) {
  const { t } = useI18n();
  const { hide } = useContextMenu();
  const [draftName, setDraftName] = useState(name);
  const [draftColor, setDraftColor] = useState(color);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [autoFocus]);
  useEffect(onActive, [onActive]);
  return (
    <div className="term-tab-group-editor">
      <input
        ref={inputRef}
        className="term-tab-group-name-input"
        value={draftName}
        maxLength={60}
        placeholder={t("tabs.group.namePlaceholder")}
        onChange={(e) => {
          setDraftName(e.target.value);
          onChange({ name: e.target.value });
        }}
        onKeyDown={(e) => {
          // Letters and arrows are for the field, not the menu's navigation.
          e.stopPropagation();
          if (e.key === "Enter") hide();
        }}
      />
      <div className="term-tab-group-swatches">
        {TAB_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={"term-tab-group-swatch" + (c === draftColor ? " is-selected" : "")}
            style={{ background: colorVar(c) }}
            aria-label={t(`tabs.color.${c}`)}
            title={t(`tabs.color.${c}`)}
            onClick={() => {
              setDraftColor(c);
              onChange({ color: c });
            }}
          />
        ))}
      </div>
    </div>
  );
}

export function TabStrip({
  tabs,
  activeId,
  dirtyIds,
  agents,
  doneIds,
  resumeAt,
  onCancelResume,
  onSelect,
  onClose,
  onNew,
  onRename,
  onDuplicate,
  onToggleNotifications,
  onPeerAccept,
  onAgentDiagnostics,
  hibernated,
  onHibernateCheck,
  onHibernate,
  onWake,
  groups,
  onSetColor,
  onCreateGroup,
  onMoveToGroup,
  onUngroupTab,
  onUpdateGroup,
  onToggleGroup,
  onDissolveGroup,
  onCloseGroup,
  onNewTabInGroup,
  onMoveTab,
  onMoveTabToEnd,
  onMoveGroup,
  editGroupRequest,
  onDragOut,
  compact,
}: TabStripProps) {
  const { t } = useI18n();
  const profiles = useProfiles();
  const tabSlot = compact ? COMPACT_TAB_SLOT : TAB_SLOT;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const openMenu = useOpenContextMenu();
  const { show: showMenu } = useContextMenu();
  // The tab being dragged, if any - state for rendering (the ghost, the
  // dimmed tab), mirrored in a ref for the pointer handlers.
  const [drag, setDrag] = useState<TabDrag | null>(null);
  const dragRef = useRef<TabDrag | null>(null);
  // Auto-scroll while dragging near the row's edge: the frame loop and a
  // pointer-to-slot function re-assigned every render (the loop outlives
  // the render that started it, and `tabs` moves on under it).
  const autoScrollRef = useRef(0);
  const reorderAtRef = useRef<(d: TabDrag, clientX: number) => void>(() => {});
  // The last live move asked of the parent: the pointer fires again before the
  // strip re-renders, and the same move twice would flicker.
  const lastMoveRef = useRef<string | null>(null);
  // A collapsed group's chip under a dragged tab: letting go drops the tab in.
  const [dropGroup, setDropGroupState] = useState<string | null>(null);
  const dropGroupRef = useRef<string | null>(null);
  // Tabs picked with Ctrl/Cmd+click, to be grouped together.
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  // A group whose editor opens as soon as its chip is on screen, and the one being edited.
  const [pendingEdit, setPendingEdit] = useState<string | null>(null);
  const [editingGroup, setEditingGroup] = useState<string | null>(null);
  const lastEditSeqRef = useRef(editGroupRequest?.seq);
  // The hover peek over a collapsed chip, and its timers.
  const [peek, setPeek] = useState<{ groupId: string; left: number; top: number } | null>(null);
  const peekShowRef = useRef(0);
  const peekHideRef = useRef(0);
  // The click that follows the pointerup ending a drag must not also count
  // as a click on the tab.
  const suppressClickRef = useRef(false);
  // Fetched once, purely to answer "is there more than one shell to offer" -
  // same list Settings uses for the default-shell picker (see
  // list_shell_options in pty.rs), already filtered there to what's actually
  // usable on this OS/machine (a WSL entry only exists here when it's really
  // installed).
  const [shellOptions, setShellOptions] = useState<ShellOption[]>([]);

  useEffect(() => {
    listShellOptions().then(setShellOptions);
  }, []);

  useEffect(() => {
    if (editingId) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editingId]);

  // Groups change the row's width too (chips, collapsed members).
  const rowContent = useMemo(() => ({ tabs, groups }), [tabs, groups]);
  const { canScrollLeft, canScrollRight } = useRowOverflow(viewportRef, rowContent);
  useActiveTabSlide(viewportRef, activeId);
  const { tabOffscreenGlow } = useTerminalSettings();
  const toolSettings = useAgentToolsSettings();
  // The tabs an agent is calling the user from (see src/calls): their logo pulses.
  const calls = useCalls();
  const callingIds = useMemo(() => new Set(calls.map((c) => c.tabId)), [calls]);

  // A vertical wheel scrolls the row sideways (a horizontal one already does).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientWidth : e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Keep the active tab in view. Done by hand on the row alone:
  // scrollIntoView could scroll the window's other containers too.
  const shownActiveRef = useRef<string | null>(null);
  useEffect(() => {
    const el = viewportRef.current;
    // Looked up by id: the row holds chips and group wrappers too, and the
    // active tab may be hidden in a collapsed group (then nothing to show).
    const tabEl = el?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeId)}"]`);
    const activeChanged = shownActiveRef.current !== activeId;
    shownActiveRef.current = activeId;
    // A drag moves tabs under the pointer; its auto-scroll owns the position.
    if (!el || !tabEl || dragRef.current?.dragging) return;
    const behavior = activeChanged ? "smooth" : "auto";
    // The arrows' overlays cover the row's edges, so a tab under one isn't
    // really in view - unless it's the first/last, where that arrow goes away.
    const leftInset = el.scrollLeft > 1 ? FADE_WIDTH : 0;
    const rightInset = el.scrollLeft + el.clientWidth < el.scrollWidth - 1 ? FADE_WIDTH : 0;
    if (tabEl.offsetLeft < el.scrollLeft + leftInset) {
      el.scrollTo({ left: tabEl.offsetLeft - FADE_WIDTH, behavior });
    } else if (tabEl.offsetLeft + tabEl.offsetWidth > el.scrollLeft + el.clientWidth - rightInset) {
      el.scrollTo({ left: tabEl.offsetLeft + tabEl.offsetWidth - el.clientWidth + FADE_WIDTH, behavior });
    }
  }, [activeId, tabs, groups]);

  useEffect(
    () => () => {
      cancelAnimationFrame(autoScrollRef.current);
      window.clearTimeout(peekShowRef.current);
      window.clearTimeout(peekHideRef.current);
    },
    [],
  );

  // Ids that left the strip drop out of the selection; Escape clears it.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const alive = new Set(tabs.map((tab) => tab.id));
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [tabs]);
  const hasSelection = selectedIds.size > 0;
  useEffect(() => {
    if (!hasSelection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedIds(new Set());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasSelection]);

  function toggleSelected(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      // The first Ctrl+click starts from the tab being looked at.
      if (next.size === 0 && id !== activeId) next.add(activeId);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setDropGroup(id: string | null) {
    if (dropGroupRef.current === id) return;
    dropGroupRef.current = id;
    setDropGroupState(id);
  }

  function scrollByPage(direction: -1 | 1) {
    const el = viewportRef.current;
    if (!el) return;
    const slots = Math.max(1, Math.floor(el.clientWidth / tabSlot));
    el.scrollBy({ left: direction * slots * tabSlot, behavior: "smooth" });
  }

  function startEditing(tab: AppTab) {
    setEditingId(tab.id);
    setDraft(tabDisplayLabel(tab));
  }

  function commitEditing() {
    if (editingId) onRename(editingId, draft);
    setEditingId(null);
  }

  function tabMenuItems(tab: AppTab, check?: HibernateCheck | null): ContextMenuItem[] {
    const items: ContextMenuItem[] = [
      // Same effect as double-clicking the label - just reachable without
      // knowing that gesture exists.
      { label: t("tabs.rename"), icon: MenuIcons.rename, onSelect: () => startEditing(tab) },
    ];
    // A delegated child's view has no agent of its own to start a second time.
    if (tab.kind === "terminal" || tab.kind === "editor" || (tab.kind === "chat" && !tab.delegate)) {
      items.push({ label: t("tabs.duplicate"), icon: MenuIcons.duplicate, onSelect: () => onDuplicate(tab.id) });
    }
    items.push({
      label: t("tabs.color"),
      submenu: [
        { label: t("tabs.color.none"), checked: !tab.color, onSelect: () => onSetColor(tab.id, undefined) },
        ...TAB_COLORS.map((c) => ({
          label: t(`tabs.color.${c}`),
          icon: <ColorSwatch color={c} />,
          checked: tab.color === c,
          onSelect: () => onSetColor(tab.id, c),
        })),
      ],
    });
    if (selectedIds.size >= 2 && selectedIds.has(tab.id)) {
      items.push({
        label: t("tabs.group.groupSelected", { count: selectedIds.size }),
        onSelect: () => {
          const gid = onCreateGroup(tabs.filter((x) => selectedIds.has(x.id)).map((x) => x.id));
          setSelectedIds(new Set());
          setPendingEdit(gid);
        },
      });
    }
    items.push({
      label: tab.group ? t("tabs.group.moveTo") : t("tabs.group.add"),
      submenu: [
        {
          label: t("tabs.group.new"),
          onSelect: () => setPendingEdit(onCreateGroup([tab.id])),
        },
        ...(groups.some((g) => g.id !== tab.group) ? [{ label: "sep-groups", separator: true }] : []),
        ...groups
          .filter((g) => g.id !== tab.group)
          .map((g, i, others) => {
            const name = g.name || t("tabs.group.unnamed");
            // Rows are keyed by label: groups sharing a name get invisible padding to stay distinct.
            const twins = others.slice(0, i).filter((o) => (o.name || t("tabs.group.unnamed")) === name).length;
            return {
              label: name + "​".repeat(twins),
              icon: <ColorSwatch color={g.color} />,
              onSelect: () => onMoveToGroup(tab.id, g.id),
            };
          }),
      ],
    });
    if (tab.group) items.push({ label: t("tabs.group.remove"), onSelect: () => onUngroupTab(tab.id) });
    // Agents that can message each other: what this tab does with their messages.
    if (onPeerAccept && toolSettings.enabled && toolSettings.messages && (tab.kind === "terminal" || (tab.kind === "chat" && !tab.delegate))) {
      const current = tab.peerAccept;
      const word = { always: t("tabs.peerAccept.always"), ask: t("tabs.peerAccept.ask"), never: t("tabs.peerAccept.never") };
      const pick = (value: PeerAccept | undefined, label: string): ContextMenuItem => ({ label, checked: current === value, onSelect: () => onPeerAccept(tab.id, value) });
      items.push({
        label: t("tabs.peerAccept.menu"),
        submenu: [
          pick(undefined, t("tabs.peerAccept.default", { value: word[defaultMessagesAccept()] })),
          pick("always", word.always),
          pick("ask", word.ask),
          pick("never", word.never),
        ],
      });
    }
    if (tab.kind === "terminal" || (tab.kind === "chat" && !tab.delegate)) {
      items.push({
        label: tab.notifyMuted ? t("tabs.unmuteNotifications") : t("tabs.muteNotifications"),
        icon: tab.notifyMuted ? MenuIcons.bell : MenuIcons.bellOff,
        onSelect: () => onToggleNotifications(tab.id),
      });
    }
    if (tab.kind === "terminal") {
      items.push({ label: t("tabs.agentDiagnostics"), onSelect: () => onAgentDiagnostics(tab.id) });
      if (onHibernate && onWake) {
        if (hibernated?.has(tab.id) || check?.hibernated) {
          items.push({ label: t("tabs.wake"), onSelect: () => onWake(tab.id) });
        } else if (check?.ok) {
          items.push({ label: t("tabs.hibernate"), onSelect: () => onHibernate(tab.id, check) });
        } else {
          // Always offered, but only when it is safe: the tooltip says what is in the way.
          const reason = check ? check.reason : agents?.has(tab.id) ? "error" : "noAgent";
          items.push({ label: t("tabs.hibernate"), disabled: true, title: t(hibernateReasonKey(reason), { name: check?.detail ?? "" }) });
        }
      }
    }
    items.push({ separator: true, label: "sep-close" });
    items.push({ label: t("common.close"), icon: MenuIcons.close, danger: true, onSelect: () => onClose(tab.id) });
    return items;
  }

  function handleTabPointerDown(e: ReactPointerEvent<HTMLDivElement>, tab: AppTab) {
    if (e.button !== 0 || editingId === tab.id) return;
    if ((e.target as HTMLElement).closest(".term-tab-close, input")) return;
    // Ctrl/Cmd+click picks the tab for grouping: no drag, no selecting.
    if (e.ctrlKey || e.metaKey) return;
    startDrag(e, "tab", tab.id);
  }

  function startDrag(e: ReactPointerEvent<HTMLDivElement>, kind: TabDrag["kind"], id: string) {
    // Captured so the drag keeps reporting even once the pointer leaves the
    // window - which is exactly where a tab gets dropped to open elsewhere.
    e.currentTarget.setPointerCapture(e.pointerId);
    lastMoveRef.current = null;
    dragRef.current = {
      kind,
      id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dragging: false,
      detached: false,
      x: e.clientX,
      y: e.clientY,
    };
  }

  function handleTabPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const current = dragRef.current;
    const strip = containerRef.current;
    if (!current || !strip || e.pointerId !== current.pointerId) return;
    if (!current.dragging) {
      if (Math.hypot(e.clientX - current.startX, e.clientY - current.startY) < DRAG_THRESHOLD) return;
      // Like a browser: the tab being dragged is the one on screen.
      if (current.kind === "tab") onSelect(current.id);
      hidePeek();
    }
    const rect = strip.getBoundingClientRect();
    const detached =
      current.kind === "tab" &&
      (e.clientY < rect.top - DETACH_MARGIN ||
        e.clientY > rect.bottom + DETACH_MARGIN ||
        e.clientX < 0 ||
        e.clientX > window.innerWidth);
    const next = { ...current, dragging: true, detached, x: e.clientX, y: e.clientY };
    dragRef.current = next;
    setDrag(next);
    if (detached) {
      cancelAnimationFrame(autoScrollRef.current);
      autoScrollRef.current = 0;
      setDropGroup(null);
      return;
    }
    // Still in the strip: slide it into place under the pointer.
    reorderAtRef.current(next, e.clientX);
    if (!autoScrollRef.current) autoScrollRef.current = requestAnimationFrame(autoScrollTick);
  }

  // Hit-tests the strip's visible tabs and chips (never a hidden tab), so it
  // works across scroll, chips and collapsed groups alike.
  reorderAtRef.current = (d, clientX) => {
    const el = viewportRef.current;
    if (!el) return;
    const nodes = Array.from(el.querySelectorAll<HTMLElement>("[data-tab-id], .term-tab-group-chip"));
    if (nodes.length === 0) return;
    const rects = nodes.map((n) => n.getBoundingClientRect());
    // The 2px gap between elements counts as the one on its left.
    const pastEnd = clientX >= rects[rects.length - 1].right + 2;
    const at = Math.max(0, rects.findIndex((r) => clientX < r.right + 2));
    const hit = pastEnd ? null : nodes[at];
    const hitRect = pastEnd ? null : rects[at];
    const hitTabId = hit?.dataset.tabId;
    const hitChipGroup = hit?.dataset.chipGroup;
    // Runs `move` unless it is the very one last asked for.
    const run = (sig: string, move: () => void) => {
      if (lastMoveRef.current === sig) return;
      lastMoveRef.current = sig;
      move();
    };

    if (d.kind === "tab") {
      const dragged = tabs.find((x) => x.id === d.id);
      if (!dragged) return;
      if (pastEnd) {
        setDropGroup(null);
        const last = tabs[tabs.length - 1];
        if (last.id !== dragged.id || dragged.group) run(`end|${dragged.id}`, () => onMoveTabToEnd(dragged.id));
        return;
      }
      if (hitTabId) {
        setDropGroup(null);
        if (hitTabId === dragged.id) {
          lastMoveRef.current = null;
          return;
        }
        const target = tabs.find((x) => x.id === hitTabId);
        if (!target) return;
        const before = tabs.indexOf(target) < tabs.indexOf(dragged);
        run(`tab|${dragged.id}|${target.id}|${before}|${target.group ?? ""}`, () => onMoveTab(dragged.id, target.id, before, target.group));
        return;
      }
      const group = groups.find((g) => g.id === hitChipGroup);
      if (!group) return;
      if (group.collapsed) {
        lastMoveRef.current = null;
        setDropGroup(dragged.group === group.id ? null : group.id);
        return;
      }
      setDropGroup(null);
      const first = tabs.find((x) => x.group === group.id && x.id !== dragged.id);
      if (!first) return;
      // Over the chip of its own group the tab steps out to the left; over another's it enters as first member.
      const into = dragged.group === group.id ? undefined : group.id;
      run(`chip|${dragged.id}|${group.id}|${into ?? ""}`, () => onMoveTab(dragged.id, first.id, true, into));
      return;
    }

    // A group dragged by its chip.
    const members = tabs.filter((x) => x.group === d.id);
    if (members.length === 0) return;
    if (pastEnd) {
      if (tabs[tabs.length - 1].group !== d.id) run(`gend|${d.id}`, () => onMoveGroup(d.id, "end"));
      return;
    }
    const hitTab = hitTabId ? tabs.find((x) => x.id === hitTabId) : undefined;
    const otherGroup = hitTab ? hitTab.group : hitChipGroup;
    if (otherGroup === d.id || !hitRect) {
      lastMoveRef.current = null;
      return;
    }
    // Which side of the one under the pointer (a whole group, if it is in one)
    // is judged by its midpoint, so the move holds still once made.
    let anchor: GroupAnchor | null = null;
    if (otherGroup) {
      const there = tabs.filter((x) => x.group === otherGroup);
      const wrapper = hit?.closest<HTMLElement>(".term-tab-group");
      const r = wrapper ? wrapper.getBoundingClientRect() : hitRect;
      anchor = clientX > r.left + r.width / 2 ? { after: there[there.length - 1].id } : { before: there[0].id };
    } else if (hitTab) {
      anchor = clientX > hitRect.left + hitRect.width / 2 ? { after: hitTab.id } : { before: hitTab.id };
    }
    if (!anchor) return;
    const target = anchor;
    run(`group|${d.id}|${JSON.stringify(target)}`, () => onMoveGroup(d.id, target));
  };

  // Runs while a tab is dragged inside the strip: near either edge of the
  // row it scrolls, faster the closer the pointer is, and the dragged tab
  // keeps following the pointer.
  function autoScrollTick() {
    autoScrollRef.current = 0;
    const current = dragRef.current;
    const el = viewportRef.current;
    if (!current?.dragging || current.detached || !el) return;
    const rect = el.getBoundingClientRect();
    const fromLeft = Math.max(0, current.x - rect.left);
    const fromRight = Math.max(0, rect.right - current.x);
    const speed = (edge: number) => ((AUTOSCROLL_EDGE - edge) / AUTOSCROLL_EDGE) * AUTOSCROLL_MAX;
    const delta = fromLeft < AUTOSCROLL_EDGE ? -speed(fromLeft) : fromRight < AUTOSCROLL_EDGE ? speed(fromRight) : 0;
    if (delta !== 0) {
      const before = el.scrollLeft;
      el.scrollLeft += delta;
      if (el.scrollLeft !== before) reorderAtRef.current(current, current.x);
    }
    autoScrollRef.current = requestAnimationFrame(autoScrollTick);
  }

  function endTabDrag(e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) {
    const current = dragRef.current;
    if (!current || e.pointerId !== current.pointerId) return;
    dragRef.current = null;
    cancelAnimationFrame(autoScrollRef.current);
    autoScrollRef.current = 0;
    const dropInto = dropGroupRef.current;
    setDropGroup(null);
    lastMoveRef.current = null;
    setDrag(null);
    if (!current.dragging) return;
    suppressClickRef.current = true;
    setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    if (cancelled || current.kind !== "tab") return;
    if (current.detached) onDragOut(current.id);
    else if (dropInto) onMoveToGroup(current.id, dropInto);
  }

  function hidePeek() {
    window.clearTimeout(peekShowRef.current);
    window.clearTimeout(peekHideRef.current);
    setPeek(null);
  }

  function scheduleHidePeek() {
    window.clearTimeout(peekShowRef.current);
    window.clearTimeout(peekHideRef.current);
    peekHideRef.current = window.setTimeout(() => setPeek(null), 200);
  }

  function scheduleShowPeek(chip: HTMLElement, groupId: string) {
    window.clearTimeout(peekHideRef.current);
    window.clearTimeout(peekShowRef.current);
    peekShowRef.current = window.setTimeout(() => {
      // Not over a drag or an open menu.
      if (dragRef.current || document.querySelector(".context-menu:not(.term-tab-group-peek)")) return;
      const rect = chip.getBoundingClientRect();
      setPeek({ groupId, left: rect.left, top: rect.bottom + 6 });
    }, 350);
  }

  function groupMenuItems(groupId: string, editorFocus = false): ContextMenuItem[] {
    const group = groups.find((g) => g.id === groupId);
    if (!group) return [];
    const members = tabs.filter((x) => x.group === groupId);
    const working = members.filter((x) => {
      const a = attentionOf(x);
      // Conversations parked in the background that are mid-turn end with their tab.
      const parkedBusy = x.kind === "chat" && (x.parked ?? []).some((p) => p.status === "busy" || p.status === "waiting");
      return a === "busy" || a === "waiting" || parkedBusy;
    });
    return [
      {
        label: "group-editor",
        custom: (
          <GroupEditor
            name={group.name}
            color={group.color}
            autoFocus={editorFocus}
            onChange={(patch) => onUpdateGroup(groupId, patch)}
            onActive={() => {
              setEditingGroup(groupId);
              return () => setEditingGroup((cur) => (cur === groupId ? null : cur));
            }}
          />
        ),
      },
      { label: "sep-group-editor", separator: true },
      { label: t("tabs.group.newTab"), onSelect: () => onNewTabInGroup(groupId) },
      { label: group.collapsed ? t("tabs.group.expand") : t("tabs.group.collapse"), onSelect: () => onToggleGroup(groupId) },
      { label: t("tabs.group.dissolve"), onSelect: () => onDissolveGroup(groupId) },
      { label: "sep-group-close", separator: true },
      {
        label: t("tabs.group.close"),
        title: t("tabs.group.tabCount", { count: members.length }),
        danger: true,
        onSelect: () => onCloseGroup(groupId, working.map(tabDisplayLabel)),
      },
    ];
  }

  const draggedTab = drag?.dragging && drag.kind === "tab" ? tabs.find((t) => t.id === drag.id) : undefined;
  const draggedGroupId = drag?.dragging && drag.kind === "group" ? drag.id : null;

  const attentionOf = (tab: AppTab) =>
    tab.kind === "terminal"
      ? agentAttention(agents?.get(tab.id), !!doneIds?.has(tab.id))
      : tab.kind === "chat"
        ? chatAttention(tab)
        : null;
  // Opt-in (Settings > Appearance): the strip's edge glows on the side of a
  // working agent's tab that is scrolled out of view.
  const busyKey = tabs
    .filter((tab) => attentionOf(tab) === "busy")
    .map((tab) => tab.id)
    .join(",");
  const hiddenBusy = useHiddenBusySides(viewportRef, busyKey, tabOffscreenGlow);

  // The shortcut's request to edit a group.
  useEffect(() => {
    if (!editGroupRequest || editGroupRequest.seq === lastEditSeqRef.current) return;
    lastEditSeqRef.current = editGroupRequest.seq;
    setPendingEdit(editGroupRequest.groupId);
  }, [editGroupRequest]);

  // A group just made has no chip until the parent has re-rendered: open its
  // editor under the chip once it is there.
  useEffect(() => {
    if (!pendingEdit || !groups.some((g) => g.id === pendingEdit)) return;
    const chip = viewportRef.current?.querySelector<HTMLElement>(`[data-group-id="${CSS.escape(pendingEdit)}"] .term-tab-group-chip`);
    if (!chip) return;
    setPendingEdit(null);
    // By hand on the row alone, like the active tab: scrollIntoView could move the window's other containers.
    const row = viewportRef.current;
    if (row && (chip.offsetLeft < row.scrollLeft || chip.offsetLeft + chip.offsetWidth > row.scrollLeft + row.clientWidth)) {
      row.scrollLeft = Math.max(0, chip.offsetLeft - FADE_WIDTH);
    }
    const rect = chip.getBoundingClientRect();
    hidePeek();
    showMenu(rect.left, rect.bottom + 6, groupMenuItems(pendingEdit, true));
  }, [pendingEdit, groups, tabs]);

  function renderTab(tab: AppTab) {
    const attention = attentionOf(tab);
    return (
          <div
            key={tab.id}
            data-tab-id={tab.id}
            style={tab.color ? ({ "--tab-color": colorVar(tab.color) } as CSSProperties) : undefined}
            className={
              "term-tab" +
              (tab.id === activeId ? " is-active" : "") +
              (callingIds.has(tab.id) ? " is-calling" : "") +
              (tab.color ? " has-color" : "") +
              (selectedIds.has(tab.id) ? " is-selected" : "") +
              (attention ? " attn-" + attention : "") +
              (draggedTab?.id === tab.id ? (drag?.detached ? " is-detached" : " is-dragging") : "")
            }
            onClick={(e) => {
              if (suppressClickRef.current) return;
              if (e.ctrlKey || e.metaKey) {
                toggleSelected(tab.id);
                return;
              }
              if (selectedIds.size > 0) setSelectedIds(new Set());
              onSelect(tab.id);
            }}
            onPointerDown={(e) => handleTabPointerDown(e, tab)}
            onPointerMove={handleTabPointerMove}
            onPointerUp={(e) => endTabDrag(e, false)}
            onPointerCancel={(e) => endTabDrag(e, true)}
            onDoubleClick={(e) => {
              // On the whole tab, not just its label: the pointerdown above
              // captures the pointer to the tab, so the label itself never
              // sees the double-click.
              if ((e.target as HTMLElement).closest(".term-tab-close, input")) return;
              startEditing(tab);
            }}
            onContextMenu={(e) => {
              // A tab with an agent asks the backend whether it can be hibernated before its menu opens.
              if (tab.kind !== "terminal" || !onHibernateCheck || !agents?.has(tab.id) || hibernated?.has(tab.id)) {
                openMenu(e, tabMenuItems(tab));
                return;
              }
              e.preventDefault();
              e.stopPropagation();
              const { clientX, clientY } = e;
              void onHibernateCheck(tab.id).then((check) => showMenu(clientX, clientY, tabMenuItems(tab, check)));
            }}
            title={tabTitle(tab, tabProfile(profiles, tab))}
          >
            {attention === "busy" && <BusySweep />}
            {tabIcon(tab, agents?.get(tab.id), doneIds?.has(tab.id), tabProfile(profiles, tab))}
            {editingId === tab.id ? (
              <input
                ref={inputRef}
                className="term-tab-rename-input"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onBlur={commitEditing}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitEditing();
                  if (e.key === "Escape") setEditingId(null);
                }}
              />
            ) : (
              <span className="term-tab-label">{tabDisplayLabel(tab)}</span>
            )}
            {(tab.kind === "terminal" || tab.kind === "chat") && tab.notifyMuted && <MutedIcon />}
            {tab.kind === "terminal" && hibernated?.has(tab.id) && <HibernatedBadge waking={hibernated.get(tab.id) === "waking"} />}
            {tab.kind === "terminal" && resumeAt?.has(tab.id) && onCancelResume && (
              <ResumeBadge at={resumeAt.get(tab.id)!} onCancel={() => onCancelResume(tab.id)} />
            )}
            {tab.kind === "editor" && dirtyIds?.has(tab.id) && (
              <span className="term-tab-dirty-dot" title={t("app.unsaved.title")} />
            )}
            <button
              type="button"
              className="term-tab-close"
              aria-label={t("tabs.closeNamed", { name: tabDisplayLabel(tab) })}
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.id);
              }}
            >
              <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
                <line x1="6" y1="6" x2="18" y2="18" />
                <line x1="18" y1="6" x2="6" y2="18" />
              </svg>
            </button>
          </div>
    );
  }

  function renderChip(group: TabGroup, members: AppTab[]) {
    const status = group.collapsed ? groupAttention(members.map(attentionOf)) : null;
    const title = groupChipTitle(group.name, members.length, status);
    return (
      <div
        role="button"
        tabIndex={0}
        aria-expanded={!group.collapsed}
        aria-label={title}
        title={title}
        data-chip-group={group.id}
        className={
          "term-tab-group-chip" +
          (group.name ? "" : " is-nameless") +
          (group.collapsed ? " is-collapsed" : "") +
          (status === "busy" ? " attn-busy" : "") +
          (dropGroup === group.id ? " is-drop-target" : "") +
          (editingGroup === group.id ? " is-editing" : "") +
          (draggedGroupId === group.id ? " is-dragging" : "")
        }
        onClick={() => {
          if (suppressClickRef.current) return;
          hidePeek();
          onToggleGroup(group.id);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onToggleGroup(group.id);
        }}
        onPointerDown={(e) => {
          if (e.button === 0) {
            hidePeek();
            startDrag(e, "group", group.id);
          }
        }}
        onPointerMove={handleTabPointerMove}
        onPointerUp={(e) => endTabDrag(e, false)}
        onPointerCancel={(e) => endTabDrag(e, true)}
        onContextMenu={(e) => {
          hidePeek();
          openMenu(e, groupMenuItems(group.id));
        }}
        onMouseEnter={(e) => {
          if (group.collapsed) scheduleShowPeek(e.currentTarget, group.id);
        }}
        onMouseLeave={scheduleHidePeek}
      >
        <GroupChipBody name={group.name} count={members.length} status={status} />
      </div>
    );
  }

  const groupById = new Map(groups.map((g) => [g.id, g]));
  // The row's children in order: a tab not in a (known) group stands alone, a
  // group's tabs - side by side - come under one wrapper with its chip.
  const rowItems: ReactNode[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const group = tabs[i].group ? groupById.get(tabs[i].group!) : undefined;
    if (!group) {
      rowItems.push(renderTab(tabs[i]));
      continue;
    }
    const members: AppTab[] = [];
    while (i < tabs.length && tabs[i].group === group.id) members.push(tabs[i++]);
    i--;
    rowItems.push(
      <div
        key={"group-" + group.id}
        data-group-id={group.id}
        className={"term-tab-group" + (group.collapsed ? " is-collapsed" : "") + (members.some((x) => x.id === activeId) ? " has-active" : "") + (draggedGroupId === group.id ? " is-dragging" : "")}
        style={{ "--group-color": colorVar(group.color) } as CSSProperties}
      >
        {renderChip(group, members)}
        <GroupMembers collapsed={group.collapsed} count={members.length} still={!!drag?.dragging}>
          {members.map(renderTab)}
        </GroupMembers>
      </div>,
    );
  }

  const peekGroup = peek ? groupById.get(peek.groupId) : undefined;
  const peekMembers = peekGroup ? tabs.filter((x) => x.group === peekGroup.id) : [];
  // The peeked group got expanded by other means (a click on a member, the menu, a shortcut): its peek is moot.
  const peekExpanded = !!peekGroup && !peekGroup.collapsed;
  useEffect(() => {
    if (!peekExpanded) return;
    window.clearTimeout(peekShowRef.current);
    window.clearTimeout(peekHideRef.current);
    setPeek(null);
  }, [peekExpanded]);

  return (
    <div className={"tab-strip" + (compact ? " is-compact" : "")} ref={containerRef} data-tauri-drag-region>
      <div className="tab-strip-scroller">
        {tabOffscreenGlow && (
          <div className={"term-tab-glow" + (canScrollLeft ? " fade-left" : "") + (canScrollRight ? " fade-right" : "")} aria-hidden>
            <div className={"term-tab-glow-side is-left" + (hiddenBusy.left ? " is-on" : "")} />
            <div className={"term-tab-glow-side is-right" + (hiddenBusy.right ? " is-on" : "")} />
          </div>
        )}
        <div
          className={"tab-strip-viewport" + (canScrollLeft ? " fade-left" : "") + (canScrollRight ? " fade-right" : "")}
          ref={viewportRef}
          data-tauri-drag-region
        >
          {rowItems}
        </div>
        <TabScrollArrows canScrollLeft={canScrollLeft} canScrollRight={canScrollRight} onScroll={scrollByPage} />
      </div>
      <button
        type="button"
        className="term-tab-new"
        aria-label={t("menu.newTerminal")}
        title={t("tabs.new.title")}
        onClick={() => onNew()}
        onContextMenu={(e) => {
          // Only worth a picker when there's an actual choice - one shell
          // (just "system") and no profile means this would open on a menu
          // with nothing useful to pick, so it falls straight through to a
          // plain new tab.
          if (shellOptions.length <= 1 && profiles.profiles.length === 0) {
            onNew();
            return;
          }
          // The profile picked at the top of the menu: undefined while it says
          // "Automatic" (like a plain click), else the profile id or null for
          // the default one. Env vars don't reach a WSL distro, so a WSL
          // shell ignores it.
          const picked: { profileId?: string | null } = {};
          const items: ContextMenuItem[] = [];
          if (profiles.profiles.length > 0) {
            items.push(
              { label: "profile", custom: <NewTabProfileRow onChange={(id) => (picked.profileId = id)} /> },
              { label: "sep-profile", separator: true },
            );
          }
          items.push(
            ...shellOptions.map((opt) => ({
              label: shellOptionLabel(opt),
              icon: shellOptionIcon(opt.id),
              onSelect: () => onNew(opt.id, wslDistroOfShell(opt.id) === undefined ? picked.profileId : undefined),
            })),
          );
          openMenu(e, items);
        }}
      >
        <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {draggedTab &&
        drag?.detached &&
        createPortal(
          <div
            className={"tab-drag-ghost" + (draggedTab.color ? " has-color" : "")}
            style={{ left: drag.x - 24, top: drag.y - 15, ...(draggedTab.color ? { "--tab-color": colorVar(draggedTab.color) } : {}) } as CSSProperties}
          >
            {tabIcon(draggedTab, agents?.get(draggedTab.id), doneIds?.has(draggedTab.id), tabProfile(profiles, draggedTab))}
            <span className="term-tab-label">{tabDisplayLabel(draggedTab)}</span>
          </div>,
          document.body,
        )}
      {peek &&
        peekGroup &&
        !drag &&
        createPortal(
          <div
            className="context-menu term-tab-group-peek"
            style={{ left: Math.max(8, Math.min(peek.left, window.innerWidth - 250)), top: peek.top, "--group-color": colorVar(peekGroup.color) } as CSSProperties}
            onMouseEnter={() => window.clearTimeout(peekHideRef.current)}
            onMouseLeave={scheduleHidePeek}
          >
            <div className="term-tab-group-peek-head">
              <span className="term-tab-group-peek-dot" />
              {peekGroup.name || t("tabs.group.unnamed")}
            </div>
            {peekMembers.map((member) => {
              const state = attentionOf(member);
              const word =
                state === "busy" ? t("agents.status.busy") : state === "waiting" ? t("agents.status.waiting") : state === "done" ? t("tabs.group.status.done") : "";
              return (
                <div
                  key={member.id}
                  role="button"
                  tabIndex={0}
                  className="term-tab-group-peek-row"
                  onClick={() => {
                    hidePeek();
                    onSelect(member.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    hidePeek();
                    onSelect(member.id);
                  }}
                >
                  {tabIcon(member, agents?.get(member.id), doneIds?.has(member.id), tabProfile(profiles, member))}
                  <span className="term-tab-group-peek-label">{tabDisplayLabel(member)}</span>
                  {word && <span className={"term-tab-group-peek-state is-" + state}>{word}</span>}
                </div>
              );
            })}
            <div className="term-tab-group-peek-hint">{t("tabs.group.peekHint")}</div>
          </div>,
          document.body,
        )}
    </div>
  );
}
