import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { t, useI18n } from "../i18n";
import { useCalls } from "../calls/callStore";
import { ChatIcon } from "../app/icons";
import { agentCliIcon } from "../plugins/icons";
import { cliName } from "../agents/cliInfo";
import { FileTypeIcon } from "../sidebar/fileIcons";
import { basename } from "../lib/path";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { BusySweep, ColorSwatch, GroupEditor, TabScrollArrows, useRowOverflow } from "../terminal/TabStrip";
import { GroupChipBody, GroupMembers, groupChipTitle, useActiveTabSlide } from "../terminal/TabGroupParts";
import { MenuIcons } from "../context-menu/menuIcons";
import { useOpenContextMenu, type ContextMenuItem } from "../context-menu/ContextMenuContext";
import { closeLauncherTab, closeRemoteEntry, connectHost, dismissPendingTab, openLauncherTab, remoteCallTabId, remoteEntries, selectRemoteKey, sendToHost, shownEntries, useHost, useHostState, type RemoteEntry } from "./remoteHosts";
import { statusLabel } from "./HostSelector";
import { closeRemoteEditor, showRemoteEditor, useRemoteEditors } from "./remoteFiles";
import { RemoteNewTab } from "./RemoteNewTab";
import { useRemoteTabDrag } from "./useRemoteTabDrag";
import { useFolderFirst } from "./ProjectLauncher";
import { groupAttention, isTabColor, TAB_COLORS, type TabColor } from "../tabs/tabGroups";
import type { ClientMsg, TabGroupInfo } from "../../shared/remote-types";
import "../terminal/tabstrip.css";
import { takeNewTabRequest, useNewTabRequest } from "../web/flowSpace/flowState";
import "./remote-hosts.css";

/** One tab-strip action as the wire carries it. */
type TabOp = Extract<ClientMsg, { t: "tabop" }>["op"];

/** GroupEditor's "being edited" hook: the remote chip has no editing state to show. */
const NO_ACTIVE = () => () => {};

type Attention = "waiting" | "busy" | "idle";

function attentionOf(entry: RemoteEntry): Attention {
  const status = entry.kind === "pty" ? entry.tab.status : entry.chat.status;
  return status === "waiting" ? "waiting" : status === "busy" ? "busy" : "idle";
}

/** The tab's colour and group as the other PC reports them (absent from older versions). */
function entryDeco(entry: RemoteEntry): { color?: string; group?: TabGroupInfo } {
  return entry.kind === "pty" ? entry.tab : entry.chat;
}

function entryLabel(entry: RemoteEntry) {
  return entry.kind === "pty" ? entry.tab.label : entry.chat.label;
}

function entryIcon(entry: RemoteEntry, attention: Attention) {
  if (entry.kind === "chat") {
    return (
      <span className="term-tab-agent">
        <span className={"term-tab-agent-logo is-" + attention}>
          <ChatIcon size={13} strokeWidth={1.8} />
        </span>
      </span>
    );
  }
  if (entry.tab.cli) {
    return (
      <span className="term-tab-agent">
        <span className={"term-tab-agent-logo is-" + attention}>{agentCliIcon(entry.tab.cli)}</span>
      </span>
    );
  }
  return <span className="term-tab-dot" />;
}

/** The tabs of another PC (its terminals and chats), in place of the local strip. */
export function RemoteTabStrip({ hostId }: { hostId: string }) {
  useI18n();
  const host = useHost(hostId);
  const { tabs, chats, activeKey, pendingTab, launcherTab } = useHostState(hostId);
  const editors = useRemoteEditors(hostId);
  const confirm = useConfirmDialog();
  const openMenu = useOpenContextMenu();
  const drag = useRemoteTabDrag(hostId, shownEntries(remoteEntries(tabs, chats), pendingTab), (host?.caps ?? []).includes("tabOps"));
  const { entries, viewportRef } = drag;
  useActiveTabSlide(viewportRef, activeKey && !editors.front ? remoteCallTabId(hostId, activeKey) : null);
  const caps = host?.caps ?? [];
  // The tabs an agent is calling the user from: their logo pulses, like in the local strip.
  const calls = useCalls();
  const callingIds = useMemo(() => new Set(calls.map((c) => c.tabId)), [calls]);
  const [newDialog, setNewDialog] = useState(false);
  const folderFirst = useFolderFirst(hostId);
  // Flow's "Nuova chat" / "Nuovo terminale" / "Apri cartella" intents open the same dialog as the "+" (hidden inside Flow).
  const newRequest = useNewTabRequest();
  useEffect(() => {
    if (!takeNewTabRequest(newRequest)) return;
    if (folderFirst) {
      openLauncherTab(hostId);
      showRemoteEditor(hostId, null);
    } else setNewDialog(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newRequest]);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // A group collapsed/expanded from here, until the other PC's next report says so.
  const [collapsedOverride, setCollapsedOverride] = useState<ReadonlyMap<string, boolean>>(new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const { canScrollLeft, canScrollRight } = useRowOverflow(viewportRef, entries.map((e) => `${e.key}:${entryLabel(e)}`).join("|") + "|" + editors.tabs.map((e) => e.path).join("|"));

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  // A vertical wheel scrolls the row sideways, like the local strip.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Keep the tab in front in view (by hand, on the row alone).
  useEffect(() => {
    const el = viewportRef.current;
    const tabEl = el?.querySelector<HTMLElement>(".term-tab.is-active");
    if (!el || !tabEl) return;
    if (tabEl.offsetLeft < el.scrollLeft) el.scrollTo({ left: tabEl.offsetLeft });
    else if (tabEl.offsetLeft + tabEl.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollTo({ left: tabEl.offsetLeft + tabEl.offsetWidth - el.clientWidth });
  }, [activeKey, entries.length, editors.front, editors.tabs.length]);

  /** One arrow click: a page of tabs, like the local strip. */
  function scrollByPage(direction: -1 | 1) {
    const el = viewportRef.current;
    if (!el) return;
    const slot = (el.querySelector<HTMLElement>(".term-tab")?.offsetWidth ?? 160) + 2;
    const slots = Math.max(1, Math.floor(el.clientWidth / slot));
    el.scrollBy({ left: direction * slots * slot, behavior: "smooth" });
  }

  async function closeEditor(path: string, dirty: boolean) {
    if (dirty) {
      const ok = await confirm({
        title: t("app.unsaved.title"),
        message: t("app.unsaved.message", { name: basename(path) }),
        confirmLabel: t("app.unsaved.confirm"),
        danger: true,
      });
      if (!ok) return;
    }
    closeRemoteEditor(hostId, path);
  }

  function startEditing(entry: RemoteEntry) {
    const can = entry.kind === "pty" ? caps.includes("rename") : caps.includes("chatRename");
    if (!can) return;
    setEditing(entry.key);
    setDraft(entryLabel(entry));
  }

  function commit(entry: RemoteEntry) {
    const label = draft.trim();
    setEditing(null);
    if (!label || label === entryLabel(entry)) return;
    if (entry.kind === "pty") void sendToHost(hostId, { t: "rename", ptyId: entry.tab.ptyId, label });
    else void sendToHost(hostId, { t: "chatrename", chatId: entry.chat.chatId, label });
  }

  function entryMenuItems(entry: RemoteEntry): ContextMenuItem[] {
    const items: ContextMenuItem[] = [];
    const canRename = entry.kind === "pty" ? caps.includes("rename") : caps.includes("chatRename");
    if (canRename) items.push({ label: t("tabs.rename"), icon: MenuIcons.rename, onSelect: () => startEditing(entry) });
    const closable = entry.kind === "pty" ? caps.includes("closeTab") : caps.includes("chatCloseTab");
    if (caps.includes("tabDeco")) {
      const deco = entryDeco(entry);
      items.push({
        label: t("tabs.color"),
        submenu: [
          { label: t("tabs.color.none"), checked: !deco.color, onSelect: () => sendTabOp(entry, { kind: "color", color: null }) },
          ...TAB_COLORS.map((c) => ({
            label: t(`tabs.color.${c}`),
            icon: <ColorSwatch color={c} />,
            checked: deco.color === c,
            onSelect: () => sendTabOp(entry, { kind: "color", color: c }),
          })),
        ],
      });
      // The host's groups, once each, in strip order.
      const seen = new Set<string>();
      const groups: TabGroupInfo[] = [];
      for (const e of entries) {
        const g = entryDeco(e).group;
        if (g && isTabColor(g.color) && !seen.has(g.id)) {
          seen.add(g.id);
          groups.push(g);
        }
      }
      const others = groups.filter((g) => g.id !== deco.group?.id);
      items.push({
        label: deco.group ? t("tabs.group.moveTo") : t("tabs.group.add"),
        submenu: [
          { label: t("tabs.group.new"), onSelect: () => sendTabOp(entry, { kind: "groupNew" }) },
          ...(others.length > 0 ? [{ label: "sep-groups", separator: true }] : []),
          ...others.map((g, i) => {
            const name = g.name || t("tabs.group.unnamed");
            // Rows are keyed by label: groups sharing a name get invisible padding to stay distinct.
            const twins = others.slice(0, i).filter((o) => (o.name || t("tabs.group.unnamed")) === name).length;
            return {
              label: name + "​".repeat(twins),
              icon: <ColorSwatch color={g.color as TabColor} />,
              onSelect: () => sendTabOp(entry, { kind: "groupMove", groupId: g.id }),
            };
          }),
        ],
      });
      if (deco.group) items.push({ label: t("tabs.group.remove"), onSelect: () => sendTabOp(entry, { kind: "ungroup" }) });
    }
    if (closable) {
      if (items.length > 0) items.push({ separator: true, label: "sep-close" });
      items.push({ label: t("common.close"), icon: MenuIcons.close, danger: true, onSelect: () => closeRemoteEntry(hostId, entry) });
    }
    return items;
  }

  // The other PC's report caught up: its word wins again.
  const reportedCollapsed = entries.map((e) => { const g = entryDeco(e).group; return g ? `${g.id}:${g.collapsed}` : ""; }).join("|");
  useEffect(() => setCollapsedOverride(new Map()), [reportedCollapsed, activeKey]);
  // The desktop ignores a collapse of the group holding its active tab, so no report comes: the guess expires.
  useEffect(() => {
    if (collapsedOverride.size === 0) return;
    const id = setTimeout(() => setCollapsedOverride(new Map()), 2000);
    return () => clearTimeout(id);
  }, [collapsedOverride]);

  /** A tab-strip action on `entry` (or, for a group's, on its first member). */
  function sendTabOp(entry: RemoteEntry, op: TabOp) {
    const target = entry.kind === "pty" ? { ptyId: entry.tab.ptyId } : { chatId: entry.chat.chatId };
    void sendToHost(hostId, { t: "tabop", target, op });
  }

  // The group name goes out once typing pauses, not per keystroke.
  const nameTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(nameTimer.current), []);
  function updateGroup(first: RemoteEntry, patch: { name?: string; color?: TabColor }) {
    if (patch.color) sendTabOp(first, { kind: "groupUpdate", color: patch.color });
    if (patch.name === undefined) return;
    const name = patch.name.slice(0, 60);
    clearTimeout(nameTimer.current);
    nameTimer.current = setTimeout(() => sendTabOp(first, { kind: "groupUpdate", name }), 300);
  }

  function groupMenuItems(members: RemoteEntry[], group: TabGroupInfo, collapsed: boolean): ContextMenuItem[] {
    const first = members[0];
    return [
      {
        label: "group-editor",
        custom: <GroupEditor name={group.name} color={group.color as TabColor} autoFocus={false} onChange={(patch) => updateGroup(first, patch)} onActive={NO_ACTIVE} />,
      },
      { label: "sep-group-editor", separator: true },
      { label: collapsed ? t("tabs.group.expand") : t("tabs.group.collapse"), onSelect: () => toggleGroup(first, group, collapsed) },
      { label: t("tabs.group.dissolve"), onSelect: () => sendTabOp(first, { kind: "groupDissolve" }) },
    ];
  }

  function toggleGroup(first: RemoteEntry, group: TabGroupInfo, collapsed: boolean) {
    if (!caps.includes("tabOps")) return;
    setCollapsedOverride((prev) => new Map(prev).set(group.id, !collapsed));
    const target = first.kind === "pty" ? { ptyId: first.tab.ptyId } : { chatId: first.chat.chatId };
    void sendToHost(hostId, { t: "tabop", target, op: { kind: "groupCollapse", collapsed: !collapsed } });
  }

  function renderEntry(entry: RemoteEntry) {
            const attention = attentionOf(entry);
            const label = entryLabel(entry);
            const cwd = entry.kind === "pty" ? entry.tab.cwd : entry.chat.cwd;
            const win = entry.kind === "pty" ? entry.tab.window : entry.chat.window;
            // A conversation still starting in this tab: nothing to act on yet.
            const ghost = entry.key === pendingTab?.key;
            const closable = !ghost && (entry.kind === "pty" ? caps.includes("closeTab") : caps.includes("chatCloseTab"));
            const deco = entryDeco(entry).color;
            const color = isTabColor(deco) ? deco : undefined;
            return (
              <div
                key={entry.key}
                data-tab-id={remoteCallTabId(hostId, entry.key)}
                data-entry-key={ghost ? undefined : entry.key}
                className={"term-tab" + (entry.key === activeKey && !editors.front ? " is-active" : "") + (color ? " has-color" : "") + (ghost ? " is-ghost" : "") + (callingIds.has(remoteCallTabId(hostId, entry.key)) ? " is-calling" : "") + (drag.dragging === entry.key ? " is-dragging" : "") + " attn-" + attention}
                style={color ? ({ "--tab-color": `var(--tab-color-${color})` } as CSSProperties) : undefined}
                title={`${label}\n${win} · ${cwd}`}
                onPointerDown={(e) => {
                  if (!ghost && editing !== entry.key && !(e.target as HTMLElement).closest(".term-tab-close, input")) drag.start(e, { kind: "tab", id: entry.key });
                }}
                onClick={() => {
                  if (drag.justDragged()) return;
                  selectRemoteKey(hostId, entry.key);
                  showRemoteEditor(hostId, null);
                }}
                onDoubleClick={(e) => {
                  if (ghost) return;
                  if ((e.target as HTMLElement).closest(".term-tab-close, input")) return;
                  startEditing(entry);
                }}
                onContextMenu={(e) => {
                  const items = ghost ? [] : entryMenuItems(entry);
                  if (items.length) openMenu(e, items);
                  else e.preventDefault();
                }}
              >
                {attention === "busy" && <BusySweep />}
                {entryIcon(entry, attention)}
                {editing === entry.key ? (
                  <input
                    ref={inputRef}
                    className="term-tab-rename-input"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onBlur={() => commit(entry)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commit(entry);
                      if (e.key === "Escape") setEditing(null);
                    }}
                  />
                ) : (
                  <span className="term-tab-label">{label}</span>
                )}
                {closable && (
                  <button
                    type="button"
                    className="term-tab-close"
                    aria-label={t("tabs.closeNamed", { name: label })}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeRemoteEntry(hostId, entry);
                    }}
                  >
                    <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
                      <line x1="6" y1="6" x2="18" y2="18" />
                      <line x1="18" y1="6" x2="6" y2="18" />
                    </svg>
                  </button>
                )}
              </div>
            );
  }

  /** The entries in strip order, a group's under its chip (hidden when collapsed), like the local strip. */
  function renderRow(): ReactNode[] {
    const out: ReactNode[] = [];
    for (let i = 0; i < entries.length; ) {
      const group = entryDeco(entries[i]).group;
      if (!group || !isTabColor(group.color)) {
        out.push(renderEntry(entries[i]));
        i++;
        continue;
      }
      const members: RemoteEntry[] = [];
      while (i < entries.length && entryDeco(entries[i]).group?.id === group.id) members.push(entries[i++]);
      const collapsed = collapsedOverride.get(group.id) ?? group.collapsed;
      const status = collapsed ? groupAttention(members.map(attentionOf)) : null;
      const title = groupChipTitle(group.name, members.length, status);
      const hasActive = !editors.front && members.some((e) => e.key === activeKey);
      const toggle = () => toggleGroup(members[0], group, collapsed);
      out.push(
        <div key={"group:" + group.id} className={"term-tab-group" + (collapsed ? " is-collapsed" : "") + (hasActive ? " has-active" : "") + (drag.dragging === "group:" + group.id ? " is-dragging" : "")} data-group-id={group.id} style={{ "--group-color": `var(--tab-color-${group.color})` } as CSSProperties}>
          <div
            role="button"
            tabIndex={0}
            aria-expanded={!collapsed}
            aria-label={title}
            title={title}
            className={"term-tab-group-chip" + (group.name ? "" : " is-nameless") + (collapsed ? " is-collapsed" : "") + (status === "busy" ? " attn-busy" : "") + (drag.dropGroup === group.id ? " is-drop-target" : "") + (drag.dragging === "group:" + group.id ? " is-dragging" : "")}
            data-chip-group={group.id}
            onPointerDown={(e) => drag.start(e, { kind: "group", id: group.id })}
            onClick={() => {
              if (!drag.justDragged()) toggle();
            }}
            onContextMenu={(e) => {
              if (caps.includes("tabDeco")) openMenu(e, groupMenuItems(members, group, collapsed));
              else e.preventDefault();
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" && e.key !== " ") return;
              e.preventDefault();
              toggle();
            }}
          >
            <GroupChipBody name={group.name} count={members.length} status={status} />
          </div>
          <GroupMembers collapsed={collapsed} count={members.length} still={!!drag.dragging}>
            {members.map(renderEntry)}
          </GroupMembers>
        </div>,
      );
    }
    return out;
  }

  const online = host?.status === "online";
  const front = entries.find((e) => e.key === activeKey);
  const frontCwd = front ? (front.kind === "pty" ? front.tab.cwd : front.chat.cwd) : null;

  return (
    <div className="tab-strip remote-tab-strip" data-tauri-drag-region>
      <div className="tab-strip-scroller">
        <div
          className={"tab-strip-viewport" + (canScrollLeft ? " fade-left" : "") + (canScrollRight ? " fade-right" : "")}
          ref={viewportRef}
          data-tauri-drag-region
        >
          {renderRow()}
          {launcherTab && (
            <div
              key={launcherTab.key}
              className={"term-tab" + (launcherTab.key === activeKey && !editors.front ? " is-active" : "")}
              onClick={() => {
                selectRemoteKey(hostId, launcherTab.key);
                showRemoteEditor(hostId, null);
              }}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                closeLauncherTab(hostId);
              }}
            >
              <span className="term-tab-dot" />
              <span className="term-tab-label">{t("remoteHosts.newTab")}</span>
              <button
                type="button"
                className="term-tab-close"
                aria-label={t("tabs.closeNamed", { name: t("remoteHosts.newTab") })}
                onClick={(e) => {
                  e.stopPropagation();
                  closeLauncherTab(hostId);
                }}
              >
                <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
                  <line x1="6" y1="6" x2="18" y2="18" />
                  <line x1="18" y1="6" x2="6" y2="18" />
                </svg>
              </button>
            </div>
          )}
          {pendingTab && !pendingTab.standIn && (
            <div
              key={pendingTab.key}
              className={"term-tab is-ghost" + (pendingTab.key === activeKey && !editors.front ? " is-active" : "")}
              onClick={() => {
                selectRemoteKey(hostId, pendingTab.key);
                showRemoteEditor(hostId, null);
              }}
            >
              {pendingTab.kind === "chat" ? (
                <span className="term-tab-agent">
                  <span className="term-tab-agent-logo is-idle">
                    <ChatIcon size={13} strokeWidth={1.8} />
                  </span>
                </span>
              ) : pendingTab.agent ? (
                <span className="term-tab-agent">
                  <span className="term-tab-agent-logo is-idle">{agentCliIcon(pendingTab.agent)}</span>
                </span>
              ) : (
                <span className="term-tab-dot" />
              )}
              <span className="term-tab-label">{pendingTab.agent ? cliName(pendingTab.agent) : t("menu.newTerminal")}</span>
              <button
                type="button"
                className="term-tab-close"
                aria-label={t("tabs.closeNamed", { name: pendingTab.agent ? cliName(pendingTab.agent) : t("menu.newTerminal") })}
                onClick={(e) => {
                  e.stopPropagation();
                  dismissPendingTab(hostId);
                }}
              >
                <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
                  <line x1="6" y1="6" x2="18" y2="18" />
                  <line x1="18" y1="6" x2="6" y2="18" />
                </svg>
              </button>
            </div>
          )}
          {editors.tabs.map((file) => (
            <div
              key={"file:" + file.path}
              className={"term-tab" + (file.path === editors.front ? " is-active" : "")}
              title={file.path}
              onClick={() => showRemoteEditor(hostId, file.path)}
              onContextMenu={(e) => openMenu(e, [{ label: t("common.close"), icon: MenuIcons.close, danger: true, onSelect: () => void closeEditor(file.path, file.dirty) }])}
            >
              <FileTypeIcon name={basename(file.path)} />
              <span className="term-tab-label">{basename(file.path)}</span>
              {file.dirty && <span className="term-tab-dirty-dot" title={t("app.unsaved.title")} />}
              <button
                type="button"
                className="term-tab-close"
                aria-label={t("tabs.closeNamed", { name: basename(file.path) })}
                onClick={(e) => {
                  e.stopPropagation();
                  void closeEditor(file.path, file.dirty);
                }}
              >
                <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
                  <line x1="6" y1="6" x2="18" y2="18" />
                  <line x1="18" y1="6" x2="6" y2="18" />
                </svg>
              </button>
            </div>
          ))}
        </div>
        <TabScrollArrows canScrollLeft={canScrollLeft} canScrollRight={canScrollRight} onScroll={scrollByPage} />
      </div>
      <button type="button" className="term-tab-new" aria-label={t("remoteHosts.newTab")} title={t("remoteHosts.newTab")} disabled={!online} onClick={() => {
        if (folderFirst) {
          openLauncherTab(hostId);
          showRemoteEditor(hostId, null);
        } else setNewDialog(true);
      }}>
        <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {newDialog && !folderFirst && <RemoteNewTab hostId={hostId} frontCwd={frontCwd} onClose={() => setNewDialog(false)} />}
      {host && !online && (
        <span className={"host-chip is-" + host.status} title={host.error ?? statusLabel(host)}>
          {host.status === "connecting" ? (host.error ? t("remoteHosts.status.retrying", { error: host.error }) : t("remoteHosts.status.connectingDots")) : host.error ? t("remoteHosts.status.refused", { error: host.error }) : t("remoteHosts.status.offlineDash")}
          {/* Retrying also ends the wait between two attempts early. */}
          {(host.status === "offline" || host.error) && (
            <button type="button" className="host-chip-retry" onClick={() => void connectHost(hostId)}>
              {t("remoteHosts.retry")}
            </button>
          )}
        </span>
      )}
    </div>
  );
}
