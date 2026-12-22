import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { MenuIcons } from "./menuIcons";
import { canUsePopup, hidePopupMenu, listenPopupEvents, openPopupMenu, refocusOwner } from "./menuPopupClient";
import { misspellingAt } from "../spellcheck/spellcheck";
import { spellMenuItems } from "../spellcheck/spellMenu";
import "./context-menu.css";

export interface ContextMenuItem {
  label: string;
  icon?: ReactNode;
  onSelect?: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Tooltip - what a disabled row says about why it is. */
  title?: string;
  separator?: boolean;
  checked?: boolean;
  /** Renders this instead of the standard icon/label button - for compound
   * rows (e.g. a browser-style zoom control) that don't fit the plain
   * label+action shape. `label` still has to be unique for React's key. */
  custom?: ReactNode;
  /** Turns this row into a flyout parent (one level deep) - clicking it opens
   * these items in a second panel next to it instead of running `onSelect`. */
  submenu?: ContextMenuItem[];
}

interface MenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
  /** Set when the menu is drawn in the popup window (over a native browser view) instead of here. */
  popupId?: number;
}

interface ContextMenuContextValue {
  show: (x: number, y: number, items: ContextMenuItem[]) => void;
  hide: () => void;
}

const ContextMenuCtx = createContext<ContextMenuContextValue | null>(null);

export function useContextMenu() {
  const ctx = useContext(ContextMenuCtx);
  if (!ctx) throw new Error("useContextMenu must be used within ContextMenuProvider");
  return ctx;
}

/** Text inputs a Cut/Paste makes sense in (a checkbox or a button doesn't). */
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number", ""]);

/** The menu for right-clicking somewhere no component has its own menu:
 * clipboard actions on a text field or a selection, nothing otherwise. The
 * browser's own menu is never shown - this replaces it. */
function fallbackMenuItems(target: EventTarget | null, t: (key: "edit.cut" | "edit.copy" | "edit.paste" | "edit.selectAll") => string): ContextMenuItem[] {
  const el = target instanceof HTMLElement ? target : null;
  const field = el?.closest<HTMLElement>("input, textarea, [contenteditable=''], [contenteditable='true']") ?? null;
  const isTextField =
    field instanceof HTMLTextAreaElement ||
    (field instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(field.type)) ||
    (field !== null && field.isContentEditable);
  const readOnly = !!field && ((field as HTMLInputElement).readOnly || (field as HTMLInputElement).disabled);
  const inField = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement;
  const selected = inField
    ? field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0)
    : (window.getSelection()?.toString() ?? "");

  if (!isTextField) {
    return selected ? [{ label: t("edit.copy"), icon: MenuIcons.duplicate, onSelect: () => void navigator.clipboard.writeText(selected).catch(() => {}) }] : [];
  }
  const focusField = () => field?.focus();
  return [
    {
      label: t("edit.cut"),
      icon: MenuIcons.cut,
      disabled: readOnly || !selected,
      onSelect: () => {
        focusField();
        document.execCommand("cut");
      },
    },
    {
      label: t("edit.copy"),
      icon: MenuIcons.duplicate,
      disabled: !selected,
      onSelect: () => void navigator.clipboard.writeText(selected).catch(() => {}),
    },
    {
      label: t("edit.paste"),
      icon: MenuIcons.paste,
      disabled: readOnly,
      onSelect: () => {
        navigator.clipboard
          .readText()
          .then((text) => {
            if (!text) return;
            focusField();
            document.execCommand("insertText", false, text);
          })
          .catch(() => {});
      },
    },
    { label: "edit-separator", separator: true },
    {
      label: t("edit.selectAll"),
      icon: MenuIcons.selectAll,
      onSelect: () => {
        focusField();
        if (inField) field.select();
        else document.execCommand("selectAll");
      },
    },
  ];
}

/** Convenience wrapper: pass straight to a React element's onContextMenu. */
export function useOpenContextMenu() {
  const { show } = useContextMenu();
  return useCallback(
    (e: React.MouseEvent, items: ContextMenuItem[]) => {
      e.preventDefault();
      e.stopPropagation();
      show(e.clientX, e.clientY, items);
    },
    [show],
  );
}

/** Clicking a menu row must not pull focus (and the selection with it) out of
 * the field it was opened on - except into the menu's own inputs. */
function keepFocus(e: React.MouseEvent) {
  if (!(e.target as HTMLElement).closest("input, textarea")) e.preventDefault();
}

export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  /** What had focus when the menu opened: it gets it back when the menu closes. */
  const returnFocusRef = useRef<HTMLElement | null>(null);
  // The flyout is one level deep and always spawned from the top-level menu
  // that's currently open - index into `menu.items`, not a separate menu
  // stack, so it's automatically torn down whenever `menu` itself closes.
  const [submenuOpenAt, setSubmenuOpenAt] = useState<{ index: number; x: number; y: number; parentLeft: number } | null>(null);

  const popupSeq = useRef(0);
  /** The menu currently shown in the popup window, for the popup's events. */
  const popupMenuRef = useRef<MenuState | null>(null);

  const hide = useCallback(() => {
    const popupId = popupMenuRef.current?.popupId;
    if (popupId !== undefined) hidePopupMenu(popupId);
    popupMenuRef.current = null;
    returnFocusRef.current?.focus();
    returnFocusRef.current = null;
    setMenu(null);
    setSubmenuOpenAt(null);
  }, []);

  const show = useCallback((x: number, y: number, items: ContextMenuItem[]) => {
    if (!returnFocusRef.current && document.activeElement instanceof HTMLElement) returnFocusRef.current = document.activeElement;
    setSubmenuOpenAt(null);
    if (!canUsePopup(items)) {
      popupMenuRef.current = null;
      setMenu({ x, y, items });
      return;
    }
    // A native browser view paints above the DOM, so the menu goes in its own window.
    const popupId = ++popupSeq.current;
    const state: MenuState = { x, y, items, popupId };
    popupMenuRef.current = state;
    setMenu(state);
    void openPopupMenu(popupId, x, y, items).then((ok) => {
      if (ok || popupMenuRef.current !== state) return;
      // The popup failed: this open falls back to the DOM menu.
      const dom = { x, y, items };
      popupMenuRef.current = null;
      setMenu((cur) => (cur === state ? dom : cur));
    });
  }, []);

  // The popup reports a picked row or its own closing (focus left it, Escape).
  useEffect(() => {
    const finish = async (id: number, refocus: boolean) => {
      const cur = popupMenuRef.current;
      if (!cur || cur.popupId !== id) return null;
      popupMenuRef.current = null;
      setMenu(null);
      if (!refocus) {
        returnFocusRef.current = null;
        return cur;
      }
      await refocusOwner();
      await new Promise((r) => requestAnimationFrame(r));
      returnFocusRef.current?.focus();
      returnFocusRef.current = null;
      return cur;
    };
    const unlisten = listenPopupEvents(
      (id, index) => void finish(id, true).then((cur) => cur?.items[index]?.onSelect?.()),
      (id, refocus) => void finish(id, refocus),
    );
    return () => void unlisten.then((off) => off());
  }, []);

  // Stable across menu open/close, so consumers of the context (every
  // component with a right-click menu) don't all re-render with it.
  const value = useMemo(() => ({ show, hide }), [show, hide]);

  // Every right-click ends up here unless a component's own menu claimed it
  // first (those stop the event): the browser's default menu is suppressed
  // everywhere, and what's left gets the clipboard menu above.
  const tRef = useRef(t);
  tRef.current = t;
  useEffect(() => {
    let latest = 0;
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      const turn = ++latest;
      const { target, clientX, clientY } = e;
      const misspelling = misspellingAt(target, clientX, clientY);
      if (misspelling) {
        // The corrections come from the backend: the menu opens with them, a few ms later.
        void spellMenuItems(misspelling, tRef.current).then((rows) => {
          if (turn === latest) show(clientX, clientY, [...rows, { label: "spell-separator", separator: true }, ...fallbackMenuItems(target, tRef.current)]);
        });
        return;
      }
      const items = fallbackMenuItems(target, tRef.current);
      if (items.length > 0) show(e.clientX, e.clientY, items);
      else hide();
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [show, hide]);

  useEffect(() => {
    if (!menu) return;
    const inPopup = menu.popupId !== undefined;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (submenuRef.current?.contains(target)) return;
      // A dropdown inside a compound row (ProfileSelect) portals its list out of the menu.
      if (e.target instanceof Element && e.target.closest("[data-profile-select-menu]")) return;
      hide();
    };
    // Capture phase: xterm stops propagation of every keydown it handles, so
    // with a terminal focused (a link menu opens right over one) a bubbling
    // listener never saw Escape.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      hide();
    };
    window.addEventListener("mousedown", onPointerDown, true);
    // The popup takes the focus, which blurs this window: that is not a dismissal.
    if (!inPopup) window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      if (!inPopup) window.removeEventListener("blur", hide);
      window.removeEventListener("resize", hide);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menu, hide]);

  const domMenu = menu && menu.popupId === undefined ? menu : null;
  let style: { left: number; top: number } | undefined;
  if (domMenu) {
    const menuWidth = 210;
    const rowHeight = 30;
    const estHeight = domMenu.items.length * rowHeight + 8;
    const left = Math.min(domMenu.x, window.innerWidth - menuWidth - 8);
    const top = Math.min(domMenu.y, window.innerHeight - estHeight - 8);
    style = { left: Math.max(8, left), top: Math.max(8, top) };
  }

  const activeSubmenu = submenuOpenAt ? menu?.items[submenuOpenAt.index]?.submenu : undefined;
  let submenuStyle: { left: number; top: number } | undefined;
  if (submenuOpenAt && activeSubmenu) {
    const menuWidth = 210;
    const rowHeight = 30;
    const estHeight = activeSubmenu.length * rowHeight + 8;
    // Opens to the right of the parent row (tab colour/group menus) unless
    // it would run off the window - App.tsx's top-right "..." menu sits at
    // the right edge, so there it flips to the left.
    const left = submenuOpenAt.x + menuWidth + 8 <= window.innerWidth
      ? submenuOpenAt.x
      : Math.max(8, submenuOpenAt.parentLeft - menuWidth - 2);
    const top = Math.min(submenuOpenAt.y, window.innerHeight - estHeight - 8);
    submenuStyle = { left: Math.max(8, left), top: Math.max(8, top) };
  }

  // Same rule as the flyout: right when a submenu fits beside the parent menu.
  const submenuOpensRight = style ? style.left + 210 + 2 + 210 + 8 <= window.innerWidth : false;

  function renderItems(entries: { item: ContextMenuItem; index: number }[], onOpenSubmenu?: (index: number, rect: DOMRect) => void) {
    return entries.map(({ item, index: i }) =>
      item.separator ? (
        <div className="context-menu-separator" key={`sep-${i}`} />
      ) : item.custom ? (
        <div className="context-menu-custom" key={item.label}>
          {item.custom}
        </div>
      ) : (
        <button
          // The index too: a correction may read like another row ("Copia").
          key={`${i}-${item.label}`}
          type="button"
          role="menuitem"
          aria-haspopup={item.submenu ? "menu" : undefined}
          className={"context-menu-item" + (item.danger ? " is-danger" : "")}
          disabled={item.disabled}
          title={item.title}
          onClick={(e) => {
            if (item.submenu) {
              onOpenSubmenu?.(i, e.currentTarget.getBoundingClientRect());
              return;
            }
            hide();
            item.onSelect?.();
          }}
        >
          {item.submenu && !submenuOpensRight ? (
            <svg className="context-menu-caret" viewBox="0 0 24 24" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" width="13" height="13" stroke="currentColor" fill="none">
              <polyline points="15 5.5 9 12 15 18.5" />
            </svg>
          ) : (
            item.icon && <span className="context-menu-icon">{item.icon}</span>
          )}
          <span className="context-menu-label">{item.label}</span>
          {item.submenu && submenuOpensRight && (
            <svg className="context-menu-caret" viewBox="0 0 24 24" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" width="13" height="13" stroke="currentColor" fill="none">
              <polyline points="9 5.5 15 12 9 18.5" />
            </svg>
          )}
          {item.checked && (
            <svg className="context-menu-check" viewBox="0 0 24 24" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" width="13" height="13" stroke="currentColor" fill="none">
              <polyline points="5 12.5 10 17.5 19 7" />
            </svg>
          )}
        </button>
      ),
    );
  }

  // Arrow keys walk the rows.
  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if ((e.target as HTMLElement).closest("input")) return;
    e.preventDefault();
    const list = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(".context-menu-item:not(:disabled)") ?? []);
    const at = list.indexOf(document.activeElement as HTMLElement);
    list[e.key === "ArrowDown" ? Math.min(at + 1, list.length - 1) : at - 1]?.focus();
  };

  return (
    <ContextMenuCtx.Provider value={value}>
      {children}
      {domMenu && (
        <div className="context-menu" ref={menuRef} style={style} role="menu" onMouseDown={keepFocus} onKeyDown={onMenuKeyDown}>
          {renderItems(domMenu.items.map((item, index) => ({ item, index })), (index, rect) =>
            setSubmenuOpenAt((prev) =>
              prev?.index === index ? null : { index, x: rect.right + 2, y: rect.top, parentLeft: rect.left },
            ),
          )}
        </div>
      )}
      {domMenu && submenuOpenAt && activeSubmenu && (
        <div className="context-menu" ref={submenuRef} style={submenuStyle} role="menu" onMouseDown={keepFocus}>
          {renderItems(activeSubmenu.map((item, index) => ({ item, index })))}
        </div>
      )}
    </ContextMenuCtx.Provider>
  );
}
