import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { accountText, entryForRef, useProfiles } from "./profiles";
import { accountRows, type AccountRow } from "./usageAccounts";
import type { AgentCli } from "../../shared/agentRegistry";
import { useOutsideClose } from "../hooks/useOutsideClose";
import "./profile-select.css";

interface Props {
  cli: AgentCli | undefined;
  /** The chosen account's profile ref; `undefined` is the default profile's main account. */
  value: string | undefined;
  onChange: (next: string | undefined) => void;
  /** The list is portaled out of a hover-driven popup: it needs to hear the pointer on the list to stay open. */
  onMenuPointerEnter?: () => void;
  onMenuPointerLeave?: () => void;
}

const MENU_MARGIN = 8;

/** Like ProfileSelect's menu: right-aligned under the button, or above it when there is little room below. */
function placeMenu(button: HTMLElement): { right: number; top?: number; bottom?: number } {
  const rect = button.getBoundingClientRect();
  const right = Math.max(MENU_MARGIN, window.innerWidth - rect.right);
  const roomBelow = window.innerHeight - rect.bottom;
  if (roomBelow < 160 && rect.top > roomBelow) return { right, bottom: window.innerHeight - rect.top + 4 };
  return { right, top: rect.bottom + 4 };
}

/** The "dot + name + chevron" selector of a usage popover, listing the accounts of one agent (one row per account, across the default
 * and the named profiles) instead of the profiles. Shares ProfileSelect's styles. Renders nothing with fewer than two accounts. */
export function AccountSelect({ cli, value, onChange, onMenuPointerEnter, onMenuPointerLeave }: Props) {
  const { t } = useI18n();
  const state = useProfiles();
  const rows: AccountRow[] = cli ? accountRows(state, cli) : [];
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<ReturnType<typeof placeMenu> | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pointerInMenu = useRef(false);
  const listId = useId();

  useOutsideClose(open, [rootRef, menuRef], () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const onResize = () => {
      if (buttonRef.current) setPos(placeMenu(buttonRef.current));
    };
    const onBlur = () => setOpen(false);
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      setOpen(false);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);
  // A list that goes away under the pointer never reports it leaving.
  useEffect(() => {
    if (open) return;
    if (pointerInMenu.current) {
      pointerInMenu.current = false;
      onMenuPointerLeave?.();
    }
  }, [open]);

  if (!cli || rows.length < 2) return null;
  const selectedEntry = entryForRef(state, value, cli);
  const selectedAt = Math.max(0, rows.findIndex((r) => r.entry === selectedEntry));
  const nameOf = (r: AccountRow) => r.profile?.name ?? t("agents.profile.default");
  const sub = (r: AccountRow) => accountText(r.entry.ident, t("profiles.apiKey"), false);
  // Several accounts in one profile share its name: the account tells them apart.
  const label = (r: AccountRow) => (rows.filter((o) => o.profileId === r.profileId).length > 1 ? (sub(r) ?? nameOf(r)) : nameOf(r));
  const current = rows[selectedAt];

  function openList() {
    setActive(selectedAt);
    if (buttonRef.current) setPos(placeMenu(buttonRef.current));
    setOpen(true);
  }

  function pick(row: AccountRow | undefined) {
    if (!row) return;
    onChange(row.entry.ref ?? undefined);
    setOpen(false);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape" && open) {
      // Only the list closes, not the popup around it.
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) openList();
      else setActive((i) => (i + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
    } else if (e.key === "Enter" && open && e.target === buttonRef.current) {
      e.preventDefault();
      pick(rows[active]);
    }
  }

  return (
    <div className="profile-select" ref={rootRef} onKeyDown={onKeyDown}>
      <button
        ref={buttonRef}
        type="button"
        className="profile-select-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        aria-label={t("agents.profile.label")}
        title={t("agents.profile.label")}
        onClick={() => (open ? setOpen(false) : openList())}
      >
        <span className={"profile-select-dot" + (current.profile ? "" : " is-default")} style={current.profile ? { background: current.profile.color } : undefined} />
        <span className="profile-select-name">{label(current)}</span>
        <svg className="profile-select-chevron" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && pos && createPortal(
        <div
          ref={menuRef}
          className="profile-select-menu"
          data-profile-select-menu
          style={{ right: pos.right, top: pos.top, bottom: pos.bottom }}
          onKeyDown={onKeyDown}
          onMouseEnter={() => {
            pointerInMenu.current = true;
            onMenuPointerEnter?.();
          }}
          onMouseLeave={() => {
            pointerInMenu.current = false;
            onMenuPointerLeave?.();
          }}
        >
          <div className="profile-select-list" id={listId} role="listbox">
            {rows.map((r, i) => (
              <div
                key={`${r.profileId ?? ""}|${r.entry.account}`}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === selectedAt}
                className={"profile-select-option" + (i === active ? " is-active" : "")}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(r)}
              >
                <span className={"profile-select-dot" + (r.profile ? "" : " is-default")} style={r.profile ? { background: r.profile.color } : undefined} />
                <span className="profile-select-text">
                  <span className="profile-select-name">{nameOf(r)}</span>
                  {sub(r) && <span className="profile-select-account">{sub(r)}</span>}
                </span>
              </div>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
