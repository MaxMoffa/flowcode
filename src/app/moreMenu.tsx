import { MonitorIcon, openHostMenu } from "../remoteHosts/HostSelector";
import { isWeb } from "../web/isWeb";
import type { ThemeMode } from "../themes/ThemeContext";
import type { ContextMenuItem } from "../context-menu/ContextMenuContext";
import { StarIcon, favoritesMenuItem } from "../favorites/FavoritesButton";
import { Icons } from "./icons";
import { ZoomRow } from "../terminal/ZoomRow";
import type { ShellCtx } from "./shellContext";

/** The header's "more options" menu. */
export function moreMenuItems(S: ShellCtx): ContextMenuItem[] {
  const {
    activeTerminal, activeTerminalId, hideMenu, isFullscreen, mode, noPairedHosts, openChangelog, openFavorite,
    newTabHere, openSettings, setMode, setPairingHost, setShortcutsDialogOpen, shellId, t, tabShell,
    toggleFullscreen,
  } = S;
  const themeModeLabels: Record<ThemeMode, string> = {
    auto: t("theme.auto"),
    light: t("theme.light"),
    dark: t("theme.dark"),
  };

  // The web build has no local terminal to zoom and no local folders to keep as favourites;
  // inside Flow's frame the page cannot go full screen.
  const framed = isWeb && window.parent !== window;
  return [
    ...(isWeb
      ? []
      : [
          { label: "zoom-row", custom: <ZoomRow tabId={activeTerminalId} /> },
          { separator: true, label: "sep-zoom" },
        ]),
    { label: t("menu.newTerminal"), icon: Icons.newTerminal, onSelect: () => newTabHere() },
    // The web build has one machine and no pairing: nothing to switch to.
    ...(isWeb
      ? []
      : noPairedHosts
        ? [{ label: t("remoteHosts.connectAnother"), icon: <MonitorIcon size={14} />, onSelect: () => setPairingHost(true) }]
        : [{ label: t("remoteHosts.switchPc"), icon: <MonitorIcon size={14} />, onSelect: openHostMenu }]),
    ...(framed
      ? []
      : [{
          label: isFullscreen ? t("menu.exitFullscreen") : t("menu.fullscreen"),
          icon: isFullscreen ? Icons.fullscreenExit : Icons.fullscreen,
          onSelect: toggleFullscreen,
        }]),
    ...(isWeb ? [] : [{
      label: t("favorites.title"),
      icon: <StarIcon />,
      submenu: [
        favoritesMenuItem({
          activeCwd: activeTerminal && !activeTerminal.busy ? activeTerminal.cwd || undefined : undefined,
          activeShell: activeTerminal ? (tabShell(activeTerminal) ?? shellId) : undefined,
          onOpenFolder: openFavorite,
          hide: hideMenu,
        }),
      ],
    }]),
    { separator: true, label: "sep-actions" },
    {
      label: t("menu.theme"),
      icon: mode === "auto" ? Icons.themeAuto : mode === "light" ? Icons.sun : Icons.moon,
      submenu: (["auto", "light", "dark"] as ThemeMode[]).map((m) => ({
        label: themeModeLabels[m],
        icon: m === "auto" ? Icons.themeAuto : m === "light" ? Icons.sun : Icons.moon,
        checked: mode === m,
        onSelect: () => setMode(m),
      })),
    },
    { separator: true, label: "sep-theme" },
    { label: t("changelog.title"), icon: Icons.changelog, onSelect: openChangelog },
    { label: t("shortcuts.title"), icon: Icons.keyboard, onSelect: () => setShortcutsDialogOpen(true) },
    { label: t("settings.title"), icon: Icons.settings, onSelect: openSettings },
  ];
}
