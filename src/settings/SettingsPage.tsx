import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTheme, type ThemeMode } from "../themes/ThemeContext";
import { useTerminalSettings } from "../terminal/TerminalSettingsContext";
import { useSettingsSection } from "./SettingsSectionContext";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { FunzionalitaPage } from "./FunzionalitaPage";
import { ProfilesSettings } from "./ProfilesSettings";
import { DEFAULT_QUICK_ACTIONS } from "../plugins/registry";
import { SHOW_HIDDEN_KEY } from "../sidebar/FileTree";
import type { PluginDef, PluginManifest } from "../plugins/types";
import type { SidebarMode } from "./modes";
import { listShellOptions, shellOptionLabel, type ShellOption } from "../terminal/shellOptions";
import { writeBool } from "../lib/storage";
import { setBrowserSetting, useBrowserSettings, type Target } from "../browser/browserSettings";
import { NOTIFICATION_KINDS, setNotificationEnabled, useNotificationSettings } from "../notifications/notificationSettings";
import { setCallsEnabled, useCallsEnabled } from "../calls/callStore";
import { setAutoResumeEnabled, setAutoResumeMessage, useAutoResumeSettings } from "../agents/autoResumeSettings";
import { setAccountRotationEnabled, useAccountRotationSettings } from "../agents/accountRotationSettings";
import { RemoteAccessSettings } from "./RemoteAccessSettings";
import { RemoteHostsSettings } from "../remoteHosts/RemoteHostsSettings";
import { AccountSettings } from "../web/auth/AccountSettings";
import { UsersSettings } from "../web/auth/UsersSettings";
import { ServerSettings } from "../web/auth/ServerSettings";
import { ShellStartDirs } from "./ShellStartDirs";
import { isDirectory } from "./isDirectory";
import { isWeb } from "../web/isWeb";
import { HostAgentsSection } from "./HostAgentsSection";
import { PalettePicker } from "./PalettePicker";
import type { AgentCli } from "../agents/cliInfo";
import { DEFAULT_CONTRAST, DEFAULT_PALETTE_ID } from "../themes/palettes";
import { useUpdater, type UpdateStatus } from "../update/UpdateContext";
import pkg from "../../package.json";
import { formatBytes } from "../../shared/format";
import { REPORT_PROBLEM_CLOSED_EVENT, diagBuildPackage, diagOpenFolder, diagReveal, diagSummary, openReportProblem, type DiagSummary } from "../diagnostics/diagnostics";
import { eventDay, eventTime } from "../diagnostics/eventWhen";
import "../diagnostics/report-problem.css";
import { LANGUAGES, t, useI18n, type LanguagePreference, type MessageKey } from "../i18n";
import { SECTION_DESCRIPTION_KEYS, SECTION_TITLE_KEYS } from "./settingsIndex";
import { NeverAskSettings } from "../favorites/NeverAskSettings";
import { Segmented, SettingRow, SettingsGroup, Switch, settingDomId } from "./SettingsControls";
import { ShortcutsSettings } from "../shortcuts/ShortcutsSettings";
import { layoutLabel, resolveNewTabLayout, useNewTabLayouts } from "../newtab/layouts";
import { DEFAULT_ACP_VIEW, useAgentViews } from "../agentViews/registry";
import { setDefaultAgentView, useDefaultAgentView } from "../agentViews/defaultView";
import { AgentViewPicker } from "./AgentViewPicker";
import { DictationSettings } from "./DictationSettings";
import { SpellcheckSettings } from "../spellcheck/SpellcheckSettings";
import { AgentUpdatesSection } from "./AgentUpdatesSection";
import { AgentToolsSettings } from "./AgentToolsSettings";
import { ConnectorsSettings } from "../connectors/ConnectorsSettings";
import "../agentViews/builtins";
import { useNewTabSettings } from "../newtab/newTabSettings";
import { isWindowsPlatform } from "../lib/path";
import "./settings-page.css";

/** Third-party libraries the app is built on, with what each is used for.
 * Kept in sync by hand with package.json / Cargo.toml - versions are not
 * repeated here since dependency ranges (`^`) already make a pinned number
 * misleading. */
const CREDITS: { name: string; use: MessageKey }[] = [
  { name: "React", use: "credits.react" },
  { name: "Vite", use: "credits.vite" },
  { name: "TypeScript", use: "credits.typescript" },
  { name: "Tauri", use: "credits.tauri" },
  { name: "CodeMirror", use: "credits.codemirror" },
  { name: "xterm.js", use: "credits.xterm" },
  { name: "portable-pty", use: "credits.portablePty" },
  { name: "sysinfo", use: "credits.sysinfo" },
  { name: "uuid", use: "credits.uuid" },
];

/** Idle times offered for chat hibernation, in minutes (0 = never). */
const HIBERNATE_CHOICES = [0, 5, 15, 30, 60, 120] as const;

interface SettingsPageProps {
  quickActionIds: string[];
  onToggleQuickAction: (id: string) => void;
  sidebarMode: SidebarMode;
  onSetSidebarMode: (mode: SidebarMode) => void;
  plugins: PluginDef[];
  onAddPlugin: (manifest: PluginManifest) => void;
  onDeletePlugin: (id: string) => void;
  favoritesButtonVisible: boolean;
  onSetFavoritesButtonVisible: (visible: boolean) => void;
  onOpenShortcutsGuide: () => void;
  /** Opens a tab running `cli`'s login under the profile. */
  onProfileLogin?: (profileId: string | null, cli: AgentCli) => void;
}

function updateStatusText(status: UpdateStatus): string {
  switch (status.kind) {
    case "upToDate":
      return t("settings.update.upToDate");
    case "available":
      return t("settings.update.available", { version: status.info.version });
    case "installing":
      return t("settings.update.installing", { version: status.info.version });
    case "error":
      return t("settings.update.error", { error: status.message });
    default:
      return "";
  }
}

export function SettingsPage({
  quickActionIds,
  onToggleQuickAction,
  sidebarMode,
  onSetSidebarMode,
  plugins,
  onAddPlugin,
  onDeletePlugin,
  favoritesButtonVisible,
  onSetFavoritesButtonVisible,
  onOpenShortcutsGuide,
  onProfileLogin,
}: SettingsPageProps) {
  const { t, language, preference: languagePreference, setPreference: setLanguagePreference } = useI18n();
  const [newTabSettings, setNewTabSettings] = useNewTabSettings();
  const newTabLayouts = useNewTabLayouts();
  const agentViewsList = useAgentViews();
  const desktopViews = agentViewsList.filter((v) => v.devices.includes("desktop"));
  const defaultView = useDefaultAgentView();
  const { mode, setMode, paletteId, setPaletteId, terminalPaletteId, setTerminalPaletteId, contrast, setContrast, glassOpacity, setGlassOpacity, resetGlassOpacity } =
    useTheme();
  const {
    fontSize,
    zoomIn,
    zoomOut,
    resetZoom,
    bannerEnabled,
    setBannerEnabled,
    shellId,
    setShellId,
    startPath,
    setStartPath,
    resetShellStartPaths,
    restoreSession,
    setRestoreSession,
    restoreContent,
    setRestoreContent,
    setConfirmLinkOpen,
    linkPreviews,
    setLinkPreviews,
    chatWebImages,
    setChatWebImages,
    chatMcpIcons,
    setChatMcpIcons,
    tabOffscreenGlow,
    setTabOffscreenGlow,
    explorerDoubleClick,
    setExplorerDoubleClick,
    newTabPage,
    setNewTabPage,
  } = useTerminalSettings();
  const { section, focusId, clearFocus } = useSettingsSection();
  const notificationSettings = useNotificationSettings();
  const callsEnabled = useCallsEnabled();
  const autoResume = useAutoResumeSettings();
  const accountRotation = useAccountRotationSettings();
  // One scroll container serves every section, so without this a section
  // opens at whatever depth the previous one was scrolled to - except when
  // arriving from a search result, which scrolls to its own row instead.
  const pageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusId) pageRef.current?.scrollTo({ top: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);
  useEffect(() => {
    if (!focusId) return;
    const el = document.getElementById(settingDomId(focusId));
    clearFocus();
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("is-flash");
    window.setTimeout(() => el.classList.remove("is-flash"), 1800);
  }, [focusId, clearFocus]);
  const confirm = useConfirmDialog();
  const { status: updateStatus, check: checkForUpdates, openDialog: openUpdateDialog } = useUpdater();
  const [versionCopied, setVersionCopied] = useState(false);
  const versionCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read from disk (not storage) since the backend applies it at launch -
  // see gpu.rs. `null` until loaded; `gpuChanged` flags a pending restart.
  const [hardwareAcceleration, setHardwareAcceleration] = useState<boolean | null>(null);
  const [gpuChanged, setGpuChanged] = useState(false);
  useEffect(() => {
    if (!isWindowsPlatform()) return;
    invoke<boolean>("get_hardware_acceleration").then(setHardwareAcceleration, () => {});
  }, []);

  async function handleSetHardwareAcceleration(enabled: boolean) {
    try {
      await invoke("set_hardware_acceleration", { enabled });
      setHardwareAcceleration(enabled);
      setGpuChanged(true);
    } catch (e) {
      window.alert(t("settings.gpu.error", { error: String(e) }));
    }
  }

  // Chat hibernation: owned by the backend (chat/hibernate.rs), `null` until read.
  const [hibernateMinutes, setHibernateMinutes] = useState<number | null>(null);
  useEffect(() => {
    if (isWeb) return;
    invoke<number>("chat_hibernation_get").then(setHibernateMinutes, () => {});
  }, []);

  async function handleSetHibernateMinutes(minutes: number) {
    try {
      await invoke("chat_hibernation_set", { minutes });
      setHibernateMinutes(minutes);
    } catch (e) {
      console.warn("chat_hibernation_set", e);
    }
  }

  // Which of the two "Cartella di avvio" choices is selected - kept as its
  // own bit of state rather than derived from `startPath !== ""`, because
  // that derivation is exactly what made the "Personalizzata" button look
  // broken: with a fresh/empty draft, `startPath` stayed "" even after
  // picking it, so the button never visually activated and the input box
  // (which was only rendered when a draft already existed) never appeared.
  const [customPathMode, setCustomPathMode] = useState(startPath !== "");
  const [startPathDraft, setStartPathDraft] = useState(startPath);
  // Which draft the verdict is for: a render with a newer draft can see the
  // previous verdict for one pass (effects run after render), so the commit
  // effect compares `path` instead of trusting a bare boolean.
  const [startPathChecked, setStartPathChecked] = useState<{ path: string; ok: boolean } | null>(null);
  const startPathValid = startPathChecked && startPathChecked.path === startPathDraft ? startPathChecked.ok : null;
  const startPathCheckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Re-validates on every keystroke (debounced) - `null` while unchecked, so
  // the commit effect below never mistakes "haven't verified yet" for
  // "verified valid".
  useEffect(() => {
    setStartPathChecked(null);
    if (!startPathDraft) return;
    if (startPathCheckTimer.current) clearTimeout(startPathCheckTimer.current);
    // A slow result for an older draft must not validate a newer one.
    let cancelled = false;
    startPathCheckTimer.current = setTimeout(() => {
      isDirectory(startPathDraft)
        .then((ok) => {
          if (!cancelled) setStartPathChecked({ path: startPathDraft, ok });
        })
        .catch(() => {
          if (!cancelled) setStartPathChecked({ path: startPathDraft, ok: false });
        });
    }, 300);
    return () => {
      cancelled = true;
      if (startPathCheckTimer.current) clearTimeout(startPathCheckTimer.current);
    };
  }, [startPathDraft]);

  // Commits the draft to the real setting only once it's confirmed to exist -
  // an invalid/half-typed draft is shown in the field (with the error hint
  // below) but never becomes `startPath`, so App.tsx can trust it outright.
  // Switching back to "Home utente" clears it immediately either way.
  useEffect(() => {
    if (!customPathMode) {
      if (startPath !== "") setStartPath("");
      return;
    }
    if (startPathValid === true && startPathDraft && startPathDraft !== startPath) {
      setStartPath(startPathDraft);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customPathMode, startPathDraft, startPathValid]);
  // Which shells make sense to offer is OS-specific (see pty.rs's
  // `list_shell_options`) - fetched once rather than hardcoded here, so this
  // list can never drift from what `pty_spawn` will actually accept.
  const [shellOptions, setShellOptions] = useState<ShellOption[]>([]);

  useEffect(() => {
    listShellOptions().then(setShellOptions);
  }, []);

  async function handleCopyVersionInfo() {
    const text = `${pkg.name} v${pkg.version} - ${pkg.description}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setVersionCopied(true);
    if (versionCopiedTimer.current) clearTimeout(versionCopiedTimer.current);
    versionCopiedTimer.current = setTimeout(() => setVersionCopied(false), 1200);
  }

  const [diag, setDiag] = useState<DiagSummary | null>(null);
  const [diagCreated, setDiagCreated] = useState<string | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  const diagCreatedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The diagnostics summary is read while the info section is shown and again once the report dialog closes.
  useEffect(() => {
    if (section !== "info") return;
    let cancelled = false;
    const load = () => {
      diagSummary().then(
        (s) => !cancelled && setDiag(s),
        (err: unknown) => console.warn("diag_summary failed", err),
      );
    };
    load();
    window.addEventListener(REPORT_PROBLEM_CLOSED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(REPORT_PROBLEM_CLOSED_EVENT, load);
    };
  }, [section]);

  useEffect(
    () => () => {
      if (diagCreatedTimer.current) clearTimeout(diagCreatedTimer.current);
    },
    [],
  );

  async function handleDiagOpenFolder() {
    try {
      await diagOpenFolder();
    } catch (e) {
      window.alert(t("settings.diagFiles.error", { error: String(e) }));
    }
  }

  async function handleDiagPackage() {
    if (diagBusy) return;
    setDiagBusy(true);
    try {
      const built = await diagBuildPackage(false, null);
      await diagReveal(built.path);
      setDiagCreated(built.name);
      if (diagCreatedTimer.current) clearTimeout(diagCreatedTimer.current);
      diagCreatedTimer.current = setTimeout(() => setDiagCreated(null), 6000);
      diagSummary().then(setDiag, () => {});
    } catch (e) {
      window.alert(t("settings.diagFiles.error", { error: String(e) }));
    }
    setDiagBusy(false);
  }

  async function handleOpenConfigDir() {
    try {
      const dir = await invoke<string>("config_dir");
      await invoke("open_with_default_app", { path: dir });
    } catch (e) {
      window.alert(t("settings.configDir.error", { error: String(e) }));
    }
  }

  /** Resets everything that makes up "how the terminal looks and behaves
   * today" back to what a fresh install would have: theme, text zoom,
   * sidebar mode, quick-action pins, glass opacity and the hidden-files
   * toggle. Deliberately leaves custom plugins, the plugins directory,
   * language, notifications/agents settings and keyboard-shortcut overrides
   * untouched: deleting a plugin the user wrote is real, silent data loss,
   * and language, notifications and shortcuts are personal preferences with
   * their own reset controls, not part of how the terminal "looks today". */
  async function handleResetTerminal() {
    const ok = await confirm({
      title: t("settings.reset.button"),
      message: t("settings.reset.confirm"),
      confirmLabel: t("settings.reset.confirmLabel"),
      danger: true,
    });
    if (!ok) return;

    setMode("auto");
    setPaletteId(DEFAULT_PALETTE_ID);
    setTerminalPaletteId(null);
    setContrast(DEFAULT_CONTRAST);
    resetGlassOpacity();
    resetZoom();
    setBannerEnabled(true);
    onSetFavoritesButtonVisible(true);
    setShellId("system");
    setCustomPathMode(false);
    setStartPathDraft("");
    resetShellStartPaths();
    setRestoreSession(true);
    setRestoreContent(true);
    setConfirmLinkOpen(true);
    setBrowserSetting("local", "app");
    setBrowserSetting("artifacts", "app");
    setBrowserSetting("external", "ask");
    setExplorerDoubleClick(true);
    setNewTabPage(true);
    onSetSidebarMode("auto");

    const toRemove = quickActionIds.filter((id) => !DEFAULT_QUICK_ACTIONS.includes(id));
    const toAdd = DEFAULT_QUICK_ACTIONS.filter((id) => !quickActionIds.includes(id));
    for (const id of [...toRemove, ...toAdd]) onToggleQuickAction(id);

    writeBool(SHOW_HIDDEN_KEY, false);
  }


  const onOff: [string, string] = [t("settings.on"), t("settings.off")];
  const browserSettings = useBrowserSettings();
  const targetOptions: { value: Target; label: string }[] = [
    { value: "app", label: t("settings.browser.app") },
    { value: "system", label: t("settings.browser.system") },
    { value: "ask", label: t("settings.browser.ask") },
  ];
  const languageOptions = (["system", ...LANGUAGES.map((l) => l.code)] as LanguagePreference[]).map((code) => ({
    value: code,
    label: code === "system" ? t("settings.language.system") : (LANGUAGES.find((l) => l.code === code)?.name ?? code),
  }));
  const updateText = updateStatusText(updateStatus);

  return (
    <div className="settings-page" ref={pageRef}>
      <div className="settings-page-inner">
        <h1 className="settings-title">{t(SECTION_TITLE_KEYS[section])}</h1>
        <p className="settings-page-desc">{t(SECTION_DESCRIPTION_KEYS[section])}</p>

        {section === "appearance" && (
          <>
            <SettingsGroup title={t("settings.group.interface")}>
              <SettingRow id="language" label={t("settings.language.label")} desc={t("settings.language.fieldDesc")}>
                <Segmented
                  ariaLabel={t("settings.language.label")}
                  value={languagePreference}
                  options={languageOptions}
                  onChange={setLanguagePreference}
                />
              </SettingRow>
              <SettingRow id="theme" label={t("settings.theme.label")} desc={t("settings.theme.fieldDesc")}>
                <Segmented<ThemeMode>
                  ariaLabel={t("settings.theme.label")}
                  value={mode}
                  options={[
                    { value: "auto", label: t("theme.auto") },
                    { value: "light", label: t("theme.light") },
                    { value: "dark", label: t("theme.dark") },
                  ]}
                  onChange={setMode}
                />
              </SettingRow>
              <SettingRow id="palette" label={t("settings.palette.label")} desc={t("settings.palette.desc")} stacked>
                <PalettePicker value={paletteId} onChange={setPaletteId} />
              </SettingRow>
              <SettingRow id="terminalPalette" label={t("settings.terminalPalette.label")} desc={t("settings.terminalPalette.desc")}>
                <Switch
                  checked={terminalPaletteId !== null}
                  onChange={(on) => setTerminalPaletteId(on ? paletteId : null)}
                  label={t("settings.terminalPalette.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              {terminalPaletteId !== null && (
                <SettingRow id="terminalPalettePick" label={t("settings.terminalPalette.pick")} desc={t("settings.terminalPalette.pickDesc")} stacked>
                  <PalettePicker
                    value={terminalPaletteId}
                    onChange={setTerminalPaletteId}
                    ariaLabel={t("settings.terminalPalette.pick")}
                  />
                </SettingRow>
              )}
              <SettingRow id="contrast" label={t("settings.contrast.label")} desc={t("settings.contrast.desc")}>
                <div className="settings-zoom-row">
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={contrast}
                    onChange={(e) => setContrast(Number(e.target.value))}
                    className="settings-opacity-slider"
                    aria-label={t("settings.contrast.label")}
                  />
                  <span className="settings-zoom-value">{Math.round(contrast * 100)}%</span>
                  <button type="button" className="settings-choice" onClick={() => setContrast(DEFAULT_CONTRAST)}>
                    {t("settings.zoom.reset")}
                  </button>
                </div>
              </SettingRow>
              <SettingRow id="transparency" label={t("settings.transparency.label")} desc={t("settings.transparency.fieldDesc")}>
                <div className="settings-zoom-row">
                  <input
                    type="range"
                    min={0.3}
                    max={1}
                    step={0.01}
                    value={glassOpacity}
                    onChange={(e) => setGlassOpacity(Number(e.target.value))}
                    className="settings-opacity-slider"
                    aria-label={t("settings.transparency.label")}
                  />
                  <span className="settings-zoom-value">{Math.round(glassOpacity * 100)}%</span>
                </div>
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup title={t("settings.group.header")}>
              <SettingRow id="favorites" label={t("settings.header.favorites")} desc={t("settings.header.favorites.desc")}>
                <Switch
                  checked={favoritesButtonVisible}
                  onChange={onSetFavoritesButtonVisible}
                  label={t("settings.header.favorites")}
                  stateLabels={[t("common.show"), t("common.hide")]}
                />
              </SettingRow>
              <SettingRow id="tabOffscreenGlow" label={t("settings.tabOffscreenGlow.label")} desc={t("settings.tabOffscreenGlow.desc")}>
                <Switch
                  checked={tabOffscreenGlow}
                  onChange={setTabOffscreenGlow}
                  label={t("settings.tabOffscreenGlow.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
            </SettingsGroup>

            <NeverAskSettings />
          </>
        )}

        {section === "terminal" && (
          <>
            <SettingsGroup title={t("settings.group.textShell")}>
              <SettingRow id="zoom" label={t("settings.zoom.label")} desc={t("settings.zoom.desc")}>
                <div className="settings-zoom-row">
                  <button type="button" className="settings-zoom-btn" aria-label={t("zoom.out")} onClick={zoomOut}>
                    −
                  </button>
                  <span className="settings-zoom-value">{fontSize}px</span>
                  <button type="button" className="settings-zoom-btn" aria-label={t("zoom.in")} onClick={zoomIn}>
                    +
                  </button>
                  <button type="button" className="settings-choice" onClick={resetZoom}>
                    {t("settings.zoom.reset")}
                  </button>
                </div>
              </SettingRow>
              {shellOptions.length > 0 && (
                <SettingRow id="shell" label={t("settings.shell.label")} desc={t("settings.shell.desc")}>
                  <Segmented
                    ariaLabel={t("settings.shell.label")}
                    value={shellId}
                    options={shellOptions.map((opt) => ({ value: opt.id, label: shellOptionLabel(opt) }))}
                    onChange={setShellId}
                  />
                </SettingRow>
              )}
              <SettingRow id="banner" label={t("settings.banner.label")} desc={t("settings.banner.desc")}>
                <Switch
                  checked={bannerEnabled}
                  onChange={setBannerEnabled}
                  label={t("settings.banner.label")}
                  stateLabels={[t("common.show"), t("common.hide")]}
                />
              </SettingRow>
              <SettingRow id="newTabPage" label={t("settings.newTabPage.label")} desc={t("settings.newTabPage.desc")}>
                <Switch
                  checked={newTabPage}
                  onChange={setNewTabPage}
                  label={t("settings.newTabPage.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              <SettingRow id="newTabLayout" label={t("settings.newTabLayout.label")} desc={t("settings.newTabLayout.desc")}>
                <Segmented
                  ariaLabel={t("settings.newTabLayout.label")}
                  value={resolveNewTabLayout(newTabSettings.layout).id}
                  options={newTabLayouts.map((layout) => ({ value: layout.id, label: layoutLabel(layout, t, language) }))}
                  onChange={(layout) => setNewTabSettings({ layout })}
                />
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup title={t("settings.group.behavior")}>
              <SettingRow id="linkPreviews" label={t("settings.linkPreviews.label")} desc={t("settings.linkPreviews.desc")}>
                <Segmented
                  ariaLabel={t("settings.linkPreviews.label")}
                  value={linkPreviews === "always" ? "always" : "never"}
                  options={[
                    { value: "always", label: t("settings.linkPreviews.always") },
                    { value: "never", label: t("settings.linkPreviews.never") },
                  ]}
                  onChange={setLinkPreviews}
                />
              </SettingRow>
              <SettingRow id="chatWebImages" label={t("settings.chatWebImages.label")} desc={t("settings.chatWebImages.desc")}>
                <Switch
                  checked={chatWebImages}
                  onChange={setChatWebImages}
                  label={t("settings.chatWebImages.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              <SettingRow id="chatMcpIcons" label={t("settings.chatMcpIcons.label")} desc={t("settings.chatMcpIcons.desc")}>
                <Switch
                  checked={chatMcpIcons}
                  onChange={setChatMcpIcons}
                  label={t("settings.chatMcpIcons.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              {!isWeb && <SpellcheckSettings />}
            </SettingsGroup>
          </>
        )}

        {section === "startup" && (
          <>
            <SettingsGroup title={t("settings.group.startFolders")}>
              <SettingRow id="startDir" stacked label={t("settings.startDir.label")} desc={t("settings.startDir.desc")}>
                <Segmented
                  ariaLabel={t("settings.startDir.label")}
                  value={customPathMode ? "custom" : "home"}
                  options={[
                    { value: "home", label: t("settings.startDir.home") },
                    { value: "custom", label: t("settings.startDir.custom") },
                  ]}
                  onChange={(v) => setCustomPathMode(v === "custom")}
                />
                {customPathMode && (
                  <>
                    <input
                      type="text"
                      className="settings-text-input"
                      value={startPathDraft}
                      placeholder={t("settings.startDir.placeholder")}
                      onChange={(e) => setStartPathDraft(e.target.value)}
                    />
                    {startPathValid === false && (
                      <span className="settings-field-hint is-error">{t("settings.startDir.notFound")}</span>
                    )}
                    {startPathValid === true && (
                      <span className="settings-field-hint is-success">{t("settings.startDir.valid")}</span>
                    )}
                  </>
                )}
              </SettingRow>
              {!isWeb && <ShellStartDirs options={shellOptions} />}
            </SettingsGroup>

            {!isWeb && <SettingsGroup title={t("settings.group.session")}>
              <SettingRow id="restore" label={t("settings.restore.label")} desc={t("settings.restore.desc")}>
                <Segmented
                  ariaLabel={t("settings.restore.label")}
                  value={restoreSession ? "restore" : "fresh"}
                  options={[
                    { value: "restore", label: t("settings.restore.restore") },
                    { value: "fresh", label: t("settings.restore.fresh") },
                  ]}
                  onChange={(v) => setRestoreSession(v === "restore")}
                />
              </SettingRow>
              {restoreSession && (
                <SettingRow
                  id="restoreContent"
                  label={t("settings.restoreContent.label")}
                  desc={t("settings.restoreContent.desc")}
                >
                  <Segmented
                    ariaLabel={t("settings.restoreContent.label")}
                    value={restoreContent ? "keep" : "clear"}
                    options={[
                      { value: "keep", label: t("settings.restoreContent.keep") },
                      { value: "clear", label: t("settings.restoreContent.clear") },
                    ]}
                    onChange={(v) => setRestoreContent(v === "keep")}
                  />
                </SettingRow>
              )}
            </SettingsGroup>}
          </>
        )}

        {section === "explorer" && (
          <SettingsGroup title={t("settings.group.panel")}>
            <SettingRow id="sidebarMode" label={t("settings.explorer.label")} desc={t("settings.explorer.fieldDesc")}>
              <Segmented<SidebarMode>
                ariaLabel={t("settings.explorer.label")}
                value={sidebarMode}
                options={[
                  { value: "auto", label: t("sidebarMode.auto") },
                  { value: "docked", label: t("sidebarMode.docked") },
                  { value: "floating", label: t("sidebarMode.floating") },
                ]}
                onChange={onSetSidebarMode}
              />
            </SettingRow>
            <SettingRow id="explorerOpen" label={t("settings.explorerOpen.label")} desc={t("settings.explorerOpen.desc")}>
              <Segmented
                ariaLabel={t("settings.explorerOpen.label")}
                value={explorerDoubleClick ? "double" : "single"}
                options={[
                  { value: "double", label: t("settings.explorerOpen.double") },
                  { value: "single", label: t("settings.explorerOpen.single") },
                ]}
                onChange={(v) => setExplorerDoubleClick(v === "double")}
              />
            </SettingRow>
          </SettingsGroup>
        )}

        {section === "agents" && (
          <>
            {isWeb ? <HostAgentsSection /> : <AgentUpdatesSection onOff={onOff} />}

            {!isWeb && <SettingsGroup title={t("settings.group.agentView")}>
              <SettingRow id="agentView" label={t("settings.agentView.label")} desc={t("settings.agentView.desc")} stacked>
                <AgentViewPicker
                  views={desktopViews}
                  value={desktopViews.some((v) => v.id === defaultView) ? defaultView : DEFAULT_ACP_VIEW}
                  onChange={setDefaultAgentView}
                />
              </SettingRow>
            </SettingsGroup>}

            <SettingsGroup title={t("settings.group.notifications")}>
              {NOTIFICATION_KINDS.filter((kind) => !isWeb || kind !== "limitReset").map((kind) => (
                <SettingRow
                  key={kind}
                  id={`notify-${kind}`}
                  label={t(`settings.notifications.${kind}.label`)}
                  desc={t(`settings.notifications.${kind}.desc`)}
                >
                  <Switch
                    checked={notificationSettings[kind]}
                    onChange={(on) => setNotificationEnabled(kind, on)}
                    label={t(`settings.notifications.${kind}.label`)}
                    stateLabels={onOff}
                  />
                </SettingRow>
              ))}
              {!isWeb && (
                <SettingRow id="agentCalls" label={t("settings.calls.label")} desc={t("settings.calls.desc")}>
                  <Switch checked={callsEnabled} onChange={setCallsEnabled} label={t("settings.calls.label")} stateLabels={onOff} />
                </SettingRow>
              )}
            </SettingsGroup>

            {!isWeb && <SettingsGroup title={t("settings.group.autoResume")}>
              <SettingRow id="accountRotation" label={t("settings.accountRotation.label")} desc={t("settings.accountRotation.description")}>
                <Switch
                  checked={accountRotation.enabled}
                  onChange={setAccountRotationEnabled}
                  label={t("settings.accountRotation.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              <SettingRow id="autoResume" label={t("settings.autoResume.label")} desc={t("settings.autoResume.description")}>
                <Switch
                  checked={autoResume.enabled}
                  onChange={setAutoResumeEnabled}
                  label={t("settings.autoResume.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              {autoResume.enabled && (
                <SettingRow id="autoResumeMessage" label={t("settings.autoResume.message")}>
                  <input
                    type="text"
                    className="settings-text-input"
                    value={autoResume.message}
                    placeholder={t("autoResume.defaultMessage")}
                    onChange={(e) => setAutoResumeMessage(e.target.value)}
                  />
                </SettingRow>
              )}
            </SettingsGroup>}

            {!isWeb && <SettingsGroup title={t("settings.group.chatHibernate")}>
              {hibernateMinutes !== null && (
                <SettingRow id="chatHibernate" label={t("settings.chatHibernate.label")} desc={t("settings.chatHibernate.desc")}>
                  <Segmented
                    value={String(hibernateMinutes)}
                    options={HIBERNATE_CHOICES.map((m) => ({
                      value: String(m),
                      label:
                        m === 0
                          ? t("settings.chatHibernate.never")
                          : m < 60
                            ? t("settings.chatHibernate.minutes", { n: m })
                            : t("settings.chatHibernate.hours", { n: m / 60 }),
                    }))}
                    onChange={(v) => void handleSetHibernateMinutes(Number(v))}
                    ariaLabel={t("settings.chatHibernate.label")}
                  />
                </SettingRow>
              )}
            </SettingsGroup>}
          </>
        )}

        {section === "agentTools" && <AgentToolsSettings />}

        {section === "connectors" && <ConnectorsSettings />}

        {section === "dictation" && <DictationSettings />}

        {section === "browser" && (
          <>
            <SettingsGroup title={t("settings.group.browserOpenWith")}>
              {(
                [
                  ["browserLocal", "local"],
                  ["browserArtifacts", "artifacts"],
                  ["browserExternal", "external"],
                ] as const
              ).map(([id, field]) => (
                <SettingRow key={id} id={id} label={t(`settings.browser.${field}.label`)} desc={t(`settings.browser.${field}.desc`)}>
                  <Segmented
                    ariaLabel={t(`settings.browser.${field}.label`)}
                    value={browserSettings[field]}
                    options={targetOptions}
                    onChange={(value) => {
                      setBrowserSetting(field, value);
                      // The phone app still reads (and syncs) the old "ask before opening links" switch.
                      if (field === "external") setConfirmLinkOpen(value === "ask");
                    }}
                  />
                </SettingRow>
              ))}
            </SettingsGroup>

            <SettingsGroup title={t("settings.group.behavior")}>
              <SettingRow id="browserAutoOpen" label={t("settings.browser.autoOpen.label")} desc={t("settings.browser.autoOpen.desc")}>
                <Switch
                  checked={browserSettings.autoOpenOnServer}
                  onChange={(on) => setBrowserSetting("autoOpenOnServer", on)}
                  label={t("settings.browser.autoOpen.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              <SettingRow id="browserAutoReload" label={t("settings.browser.autoReload.label")} desc={t("settings.browser.autoReload.desc")}>
                <Switch
                  checked={browserSettings.autoReloadArtifacts}
                  onChange={(on) => setBrowserSetting("autoReloadArtifacts", on)}
                  label={t("settings.browser.autoReload.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              <SettingRow id="browserScripts" label={t("settings.browser.scripts.label")} desc={t("settings.browser.scripts.desc")}>
                <Switch
                  checked={browserSettings.artifactScripts}
                  onChange={(on) => setBrowserSetting("artifactScripts", on)}
                  label={t("settings.browser.scripts.label")}
                  stateLabels={onOff}
                />
              </SettingRow>
              {!isWeb && (document.documentElement.dataset.platform === "macos" || document.documentElement.dataset.platform === "linux") && (
                <SettingRow id="browserUnderlay" label={t("settings.browser.underlay.label")} desc={t("settings.browser.underlay.desc")}>
                  <Switch checked={browserSettings.underlay} onChange={(on) => setBrowserSetting("underlay", on)} label={t("settings.browser.underlay.label")} stateLabels={onOff} />
                </SettingRow>
              )}
            </SettingsGroup>

            {!isWeb && <SettingsGroup title={t("settings.group.browserControl")} desc={t("settings.group.browserControl.desc")}>
              <SettingRow id="browserControl" label={t("settings.browser.control.label")} desc={t("settings.browser.control.desc")}>
                <Segmented
                  ariaLabel={t("settings.browser.control.label")}
                  value={browserSettings.control}
                  options={[
                    { value: "off", label: t("settings.browser.control.off") },
                    { value: "ask", label: t("settings.browser.control.ask") },
                    { value: "local", label: t("settings.browser.control.local") },
                  ]}
                  onChange={(value) => setBrowserSetting("control", value)}
                />
              </SettingRow>
              <SettingRow id="browserEval" label={t("settings.browser.eval.label")} desc={t("settings.browser.eval.desc")}>
                <Segmented
                  ariaLabel={t("settings.browser.eval.label")}
                  value={browserSettings.eval}
                  options={[
                    { value: "never", label: t("settings.browser.eval.never") },
                    { value: "local", label: t("settings.browser.eval.local") },
                    { value: "ask", label: t("settings.browser.eval.ask") },
                    { value: "always", label: t("settings.browser.eval.always") },
                  ]}
                  onChange={(value) => setBrowserSetting("eval", value)}
                />
              </SettingRow>
              <SettingRow id="browserExternalInteract" label={t("settings.browser.externalInteract.label")} desc={<>{t("settings.browser.externalInteract.desc")}<span className="settings-row-warn">{t("settings.browser.externalInteract.warn")}</span></>}>
                <Segmented
                  ariaLabel={t("settings.browser.externalInteract.label")}
                  value={browserSettings.externalInteract}
                  options={[
                    { value: "no", label: t("settings.browser.externalInteract.no") },
                    { value: "ask", label: t("settings.browser.externalInteract.ask") },
                    { value: "yes", label: t("settings.browser.externalInteract.yes") },
                  ]}
                  onChange={(value) => setBrowserSetting("externalInteract", value)}
                />
              </SettingRow>
              <SettingRow id="browserPauseOnUser" label={t("settings.browser.pauseOnUser.label")} desc={t("settings.browser.pauseOnUser.desc")}>
                <Switch checked={browserSettings.pauseOnUser} onChange={(on) => setBrowserSetting("pauseOnUser", on)} label={t("settings.browser.pauseOnUser.label")} stateLabels={onOff} />
              </SettingRow>
              <SettingRow id="browserHighlight" label={t("settings.browser.highlight.label")} desc={t("settings.browser.highlight.desc")}>
                <Switch checked={browserSettings.highlightActions} onChange={(on) => setBrowserSetting("highlightActions", on)} label={t("settings.browser.highlight.label")} stateLabels={onOff} />
              </SettingRow>
            </SettingsGroup>}
          </>
        )}

        {section === "remote" && (
          <>
            <RemoteAccessSettings />
            <RemoteHostsSettings />
          </>
        )}

        {section === "account" && <AccountSettings />}

        {section === "users" && <UsersSettings />}

        {section === "server" && <ServerSettings />}

        {section === "shortcuts" && <ShortcutsSettings onOpenGuide={onOpenShortcutsGuide} />}

        {section === "funzionalita" && (
          <div id={settingDomId("features")}>
            <FunzionalitaPage
              plugins={plugins}
              enabledIds={quickActionIds}
              onToggleEnabled={onToggleQuickAction}
              onAdd={onAddPlugin}
              onDelete={onDeletePlugin}
            />
          </div>
        )}

        {section === "profiles" && <ProfilesSettings onLogin={onProfileLogin} />}

        {section === "experimental" && (
          <SettingsGroup title={t("settings.section.experimental")}>
            <div className="settings-empty-lab">
              <svg className="settings-empty-lab-art" viewBox="0 0 96 96" aria-hidden>
                <path className="lab-glass" d="M38 14h20M41 14v24L22 72a8 8 0 0 0 7 12h38a8 8 0 0 0 7-12L55 38V14" />
                <path className="lab-line" d="M31 60h34" />
                <circle className="lab-bubble b1" cx="44" cy="52" r="2.5" />
                <circle className="lab-bubble b2" cx="52" cy="46" r="1.8" />
                <circle className="lab-bubble b3" cx="48" cy="40" r="1.3" />
              </svg>
              <strong>{t("settings.experimental.empty.title")}</strong>
              <p>{t("settings.experimental.empty.desc")}</p>
            </div>
          </SettingsGroup>
        )}

        {section === "info" && (
          <>
            <SettingsGroup title={t("settings.group.version")} desc={pkg.description}>
              <SettingRow id="version" label={`${pkg.name} v${pkg.version}`} desc={t("settings.version.copyDesc")}>
                <button type="button" className="settings-choice" onClick={handleCopyVersionInfo}>
                  {versionCopied ? t("common.copied") : t("settings.version.copy")}
                </button>
              </SettingRow>
              <SettingRow
                id="updates"
                label={t("settings.updates.label")}
                desc={
                  <>
                    {t("settings.updates.desc")}
                    {updateText && <span className="settings-row-status">{updateText}</span>}
                  </>
                }
              >
                {updateStatus.kind === "available" || updateStatus.kind === "installing" ? (
                  <button type="button" className="settings-choice is-primary" onClick={openUpdateDialog}>
                    {t("settings.updates.install", { version: updateStatus.info.version })}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="settings-choice"
                    disabled={updateStatus.kind === "checking"}
                    onClick={() => void checkForUpdates(true)}
                  >
                    {updateStatus.kind === "checking" ? t("common.checking") : t("settings.updates.check")}
                  </button>
                )}
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup title={t("settings.group.diagnostics")}>
              <SettingRow
                id="reportProblem"
                label={t("settings.reportProblem.label")}
                desc={
                  <>
                    {t("settings.reportProblem.desc")}
                    {diag?.recent && (
                      <span className="settings-pill is-warn">
                        {t("settings.reportProblem.pill", { when: `${eventDay(diag.recent.atMs, language)} ${eventTime(diag.recent.atMs, language)}` })}
                      </span>
                    )}
                  </>
                }
              >
                <button type="button" className="settings-choice is-primary" onClick={() => openReportProblem()}>
                  {t("settings.reportProblem.button")}
                </button>
              </SettingRow>
              <SettingRow
                id="diagnosticFiles"
                label={t("settings.diagFiles.label")}
                desc={
                  <>
                    {t("settings.diagFiles.desc")}
                    {(diagCreated || diag) && (
                      <span className="settings-row-status">
                        {diagCreated
                          ? t("settings.diagFiles.created", { name: diagCreated })
                          : diag && t("settings.diagFiles.status", { logs: diag.logCount, dumps: diag.dumpCount, crashes: diag.crashCount, size: formatBytes(diag.totalBytes) })}
                      </span>
                    )}
                  </>
                }
              >
                <button type="button" className="settings-choice" onClick={() => void handleDiagOpenFolder()}>
                  {t("settings.diagFiles.open")}
                </button>
                <button type="button" className="settings-choice" disabled={diagBusy} onClick={() => void handleDiagPackage()}>
                  {t("settings.diagFiles.package")}
                </button>
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup title={t("settings.group.maintenance")}>
              <SettingRow id="configDir" label={t("settings.configDir.label")} desc={t("settings.configDir.desc")}>
                <button type="button" className="settings-choice" onClick={handleOpenConfigDir}>
                  {t("settings.configDir.open")}
                </button>
              </SettingRow>
              {hardwareAcceleration !== null && (
                <SettingRow
                  id="gpu"
                  label={t("settings.gpu.label")}
                  desc={
                    <>
                      {t("settings.gpu.desc")}
                      {gpuChanged && <span className="settings-row-status">{t("settings.gpu.restart")}</span>}
                    </>
                  }
                >
                  <Switch
                    checked={hardwareAcceleration}
                    onChange={(on) => void handleSetHardwareAcceleration(on)}
                    label={t("settings.gpu.label")}
                    stateLabels={onOff}
                  />
                </SettingRow>
              )}
              <SettingRow id="reset" label={t("settings.reset.label")} desc={t("settings.reset.desc")}>
                <button type="button" className="settings-choice is-danger" onClick={handleResetTerminal}>
                  {t("settings.reset.button")}
                </button>
              </SettingRow>
            </SettingsGroup>

            <SettingsGroup id="credits" title={t("settings.group.credits")} desc={t("settings.credits.desc")}>
              <ul className="settings-credits-list">
                {CREDITS.map((c) => (
                  <li key={c.name} className="settings-credits-item">
                    <span className="settings-credits-name">{c.name}</span> — {t(c.use)}
                  </li>
                ))}
              </ul>
            </SettingsGroup>
          </>
        )}
      </div>
    </div>
  );
}
