import { useEffect, useRef, useState } from "react";
import { t, useI18n } from "../i18n";
import { ChatIcon } from "../app/icons";
import { agentCliIcon } from "../plugins/icons";
import { FileTypeIcon } from "../sidebar/fileIcons";
import { basename } from "../lib/path";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { BusySweep, TabScrollArrows, useRowOverflow } from "../terminal/TabStrip";
import { MenuIcons } from "../context-menu/menuIcons";
import { useOpenContextMenu, type ContextMenuItem } from "../context-menu/ContextMenuContext";
import { closeRemoteEntry, connectHost, remoteCallTabId, remoteEntries, selectRemoteKey, sendToHost, useHost, useHostState, type RemoteEntry } from "./remoteHosts";
import { statusLabel } from "./HostSelector";
import { closeRemoteEditor, showRemoteEditor, useRemoteEditors } from "./remoteFiles";
import { RemoteNewTab } from "./RemoteNewTab";
import "../terminal/tabstrip.css";
import "./remote-hosts.css";

type Attention = "waiting" | "busy" | "idle";

function attentionOf(entry: RemoteEntry): Attention {
  const status = entry.kind === "pty" ? entry.tab.status : entry.chat.status;
  return status === "waiting" ? "waiting" : status === "busy" ? "busy" : "idle";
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
  const { tabs, chats, activeKey } = useHostState(hostId);
  const editors = useRemoteEditors(hostId);
  const confirm = useConfirmDialog();
  const openMenu = useOpenContextMenu();
  const entries = remoteEntries(tabs, chats);
  const caps = host?.caps ?? [];
  const [newDialog, setNewDialog] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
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
    if (closable) {
      if (items.length > 0) items.push({ separator: true, label: "sep-close" });
      items.push({ label: t("common.close"), icon: MenuIcons.close, danger: true, onSelect: () => closeRemoteEntry(hostId, entry) });
    }
    return items;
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
          {entries.map((entry) => {
            const attention = attentionOf(entry);
            const label = entryLabel(entry);
            const cwd = entry.kind === "pty" ? entry.tab.cwd : entry.chat.cwd;
            const win = entry.kind === "pty" ? entry.tab.window : entry.chat.window;
            const closable = entry.kind === "pty" ? caps.includes("closeTab") : caps.includes("chatCloseTab");
            return (
              <div
                key={entry.key}
                data-tab-id={remoteCallTabId(hostId, entry.key)}
                className={"term-tab" + (entry.key === activeKey && !editors.front ? " is-active" : "") + " attn-" + attention}
                title={`${label}\n${win} · ${cwd}`}
                onClick={() => {
                  selectRemoteKey(hostId, entry.key);
                  showRemoteEditor(hostId, null);
                }}
                onDoubleClick={(e) => {
                  if ((e.target as HTMLElement).closest(".term-tab-close, input")) return;
                  startEditing(entry);
                }}
                onContextMenu={(e) => {
                  const items = entryMenuItems(entry);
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
          })}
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
      <button type="button" className="term-tab-new" aria-label={t("remoteHosts.newTab")} title={t("remoteHosts.newTab")} disabled={!online} onClick={() => setNewDialog(true)}>
        <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {newDialog && <RemoteNewTab hostId={hostId} frontCwd={frontCwd} onClose={() => setNewDialog(false)} />}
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
