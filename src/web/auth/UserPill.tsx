import { useState } from "react";
import { useContextMenu, type ContextMenuItem } from "../../context-menu/ContextMenuContext";
import { t, useI18n } from "../../i18n";
import type { SettingsSection } from "../../settings/SettingsSectionContext";
import { logout } from "./authApi";
import { useAuthHost, useAuthUser } from "./authStore";
import { PairDesktopDialog } from "./PairDesktopDialog";
import { UserAvatar } from "./UserAvatar";
import "./account.css";

/** First row of the account menu: who is signed in and on which machine. */
function MenuHeader({ name, display, admin, host }: { name: string; display: string; admin: boolean; host: string }) {
  return (
    <div className="account-menu-who">
      <UserAvatar name={name} display={display} size={34} />
      <div className="account-menu-text">
        <div className="account-menu-name">
          <b>{display}</b>
          {admin && <span className="account-badge">{t("account.role.admin")}</span>}
        </div>
        <div className="account-menu-sub">{t("account.menu.onHost", { user: name, host })}</div>
      </div>
    </div>
  );
}

/** The header's top-left identity (variant A): the person, not the machine. Its menu holds the account actions; the machine's name appears only there. */
export function UserPill({ isNarrow, onOpenSettings }: { isNarrow: boolean; onOpenSettings: (section: SettingsSection) => void }) {
  useI18n();
  const user = useAuthUser();
  const host = useAuthHost();
  const { show } = useContextMenu();
  const [pairing, setPairing] = useState(false);
  if (!user) return null;

  function open(e: React.MouseEvent<HTMLElement>) {
    if (!user) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const items: ContextMenuItem[] = [
      { label: "who", custom: <MenuHeader name={user.name} display={user.display} admin={user.role === "admin"} host={host?.name ?? ""} /> },
      { label: "sep-who", separator: true },
      { label: t("account.menu.account"), onSelect: () => onOpenSettings("account") },
      ...(user.role === "admin" ? [{ label: t("account.menu.users"), onSelect: () => onOpenSettings("users") }] : []),
      { label: t("settings.title"), onSelect: () => onOpenSettings("appearance") },
      { label: t("account.menu.pair"), onSelect: () => setPairing(true) },
      { label: "sep-out", separator: true },
      {
        label: t("account.menu.signOut"),
        danger: true,
        onSelect: () => void logout().finally(() => window.location.reload()),
      },
    ];
    show(rect.left, rect.bottom + 4, items);
  }

  return (
    <>
      <button type="button" className="user-pill" aria-haspopup="menu" title={user.display} aria-label={t("account.pill", { name: user.display })} onClick={open}>
        <UserAvatar name={user.name} display={user.display} />
        {!isNarrow && <span className="user-pill-name">{user.display}</span>}
      </button>
      {pairing && <PairDesktopDialog onClose={() => setPairing(false)} />}
    </>
  );
}
