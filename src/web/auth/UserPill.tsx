import { useState } from "react";
import { useContextMenu, type ContextMenuItem } from "../../context-menu/ContextMenuContext";
import { t, useI18n } from "../../i18n";
import type { SettingsSection } from "../../settings/SettingsSectionContext";
import { logout } from "./authApi";
import { useAuthHost, useAuthUser } from "./authStore";
import { PairDesktopDialog } from "./PairDesktopDialog";
import { UserAvatar } from "./UserAvatar";
import { iconSvg } from "../../context-menu/menuIcons";
import { useHost } from "../../remoteHosts/remoteHosts";
import { WEB_HOST_ID } from "../isWeb";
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

/** Width of the account menu (MenuHeader sets min 220px + padding), for right alignment. */
const MENU_WIDTH = 240;

const ICONS = {
  account: iconSvg(<><circle cx="12" cy="8" r="3.5" /><path d="M5 19.5c1.2-3.3 3.8-5 7-5s5.8 1.7 7 5" /></>),
  settings: iconSvg(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>),
  users: iconSvg(<><circle cx="9" cy="8" r="3" /><path d="M3.5 19c.9-2.9 3-4.5 5.5-4.5s4.6 1.6 5.5 4.5" /><path d="M16 5.5a3 3 0 0 1 0 5.5M17.5 14.8c1.4.6 2.4 2 3 4.2" /></>),
  pair: iconSvg(<><rect x="3" y="4" width="14" height="10" rx="1.5" /><path d="M7 18h6M10 14v4" /><rect x="17" y="9" width="4" height="9" rx="1" /></>),
  signOut: iconSvg(<><path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3" /><path d="M10 16l-4-4 4-4M6 12h10" /></>),
  server: iconSvg(<><rect x="4" y="4" width="16" height="7" rx="1.5" /><rect x="4" y="13" width="16" height="7" rx="1.5" /><path d="M8 7.5h.01M8 16.5h.01" /></>),
};

/** The header's identity (variant B): the signed-in person's avatar closes the bar on the right, with a dot for the
 * link to the machine. Its menu holds the account actions and settings; the machine's name appears only there. */
export function UserPill({ onOpenSettings }: { onOpenSettings: (section: SettingsSection) => void }) {
  useI18n();
  const user = useAuthUser();
  const host = useAuthHost();
  const { show } = useContextMenu();
  const [pairing, setPairing] = useState(false);
  const status = useHost(WEB_HOST_ID)?.status ?? "connecting";
  if (!user) return null;

  function open(e: React.MouseEvent<HTMLElement>) {
    if (!user) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const items: ContextMenuItem[] = [
      { label: "who", custom: <MenuHeader name={user.name} display={user.display} admin={user.role === "admin"} host={host?.name ?? ""} /> },
      { label: "sep-who", separator: true },
      { label: t("account.menu.account"), icon: ICONS.account, onSelect: () => onOpenSettings("account") },
      { label: t("settings.title"), icon: ICONS.settings, onSelect: () => onOpenSettings("appearance") },
      ...(user.role === "admin"
        ? [
            { label: t("account.menu.users"), icon: ICONS.users, onSelect: () => onOpenSettings("users") },
            { label: t("settings.section.server"), icon: ICONS.server, onSelect: () => onOpenSettings("server") },
          ]
        : []),
      { label: t("account.menu.pair"), icon: ICONS.pair, onSelect: () => setPairing(true) },
      { label: "sep-out", separator: true },
      {
        label: t("account.menu.signOut"),
        icon: ICONS.signOut,
        danger: true,
        onSelect: () => void logout().finally(() => window.location.reload()),
      },
    ];
    // Right-aligned under the avatar (the menu keeps itself inside the window).
    show(rect.right - MENU_WIDTH, rect.bottom + 6, items);
  }

  return (
    <>
      <button type="button" className="user-pill" aria-haspopup="menu" title={user.display} aria-label={t("account.pill", { name: user.display })} onClick={open}>
        <UserAvatar name={user.name} display={user.display} size={24} />
        <span className={"user-pill-status is-" + status} aria-hidden="true" />
      </button>
      {pairing && <PairDesktopDialog onClose={() => setPairing(false)} />}
    </>
  );
}
