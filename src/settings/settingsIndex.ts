import type { MessageKey } from "../i18n";
import type { SettingsSection } from "./SettingsSectionContext";
import { SHORTCUT_ACTIONS } from "../shortcuts/shortcuts";
import { isWeb } from "../web/isWeb";

export const SECTION_TITLE_KEYS: Record<SettingsSection, MessageKey> = {
  appearance: "settings.section.appearance",
  terminal: "settings.section.terminal",
  startup: "settings.section.startup",
  explorer: "settings.section.explorer",
  agents: "settings.section.agents",
  agentTools: "settings.section.agentTools",
  connectors: "settings.section.connectors",
  dictation: "settings.section.dictation",
  browser: "settings.section.browser",
  remote: "settings.section.remote",
  shortcuts: "settings.section.shortcuts",
  funzionalita: "settings.section.features",
  profiles: "settings.section.profiles",
  experimental: "settings.section.experimental",
  info: "settings.section.info",
  account: "settings.section.account",
  users: "settings.section.users",
  server: "settings.section.server",
};

export const SECTION_DESCRIPTION_KEYS: Record<SettingsSection, MessageKey> = {
  appearance: "settings.section.appearance.desc",
  terminal: "settings.section.terminal.desc",
  startup: "settings.section.startup.desc",
  explorer: "settings.section.explorer.desc",
  agents: "settings.section.agents.desc",
  agentTools: "settings.section.agentTools.desc",
  connectors: "settings.section.connectors.desc",
  dictation: "settings.section.dictation.desc",
  browser: "settings.section.browser.desc",
  remote: "settings.section.remote.desc",
  shortcuts: "settings.section.shortcuts.desc",
  funzionalita: "settings.section.features.desc",
  profiles: "settings.section.profiles.desc",
  experimental: "settings.section.experimental.desc",
  info: "settings.section.info.desc",
  account: "settings.section.account.desc",
  users: "settings.section.users.desc",
  server: "settings.section.server.desc",
};

export const SECTION_SHORT_KEYS: Record<SettingsSection, MessageKey> = {
  appearance: "settings.section.appearance.short",
  terminal: "settings.section.terminal.short",
  startup: "settings.section.startup.short",
  explorer: "settings.section.explorer.short",
  agents: "settings.section.agents.short",
  agentTools: "settings.section.agentTools.short",
  connectors: "settings.section.connectors.short",
  dictation: "settings.section.dictation.short",
  browser: "settings.section.browser.short",
  remote: "settings.section.remote.short",
  shortcuts: "settings.section.shortcuts.short",
  funzionalita: "settings.section.features.short",
  profiles: "settings.section.profiles.short",
  experimental: "settings.section.experimental.short",
  info: "settings.section.info.short",
  account: "settings.section.account.short",
  users: "settings.section.users.short",
  server: "settings.section.server.short",
};

/** The web build keeps what lives in the browser's own storage; the rest configures this machine's backend (shells, models, updates, remote access). */
const WEB_SECTIONS: readonly SettingsSection[] = ["appearance", "terminal", "explorer", "agents", "browser", "shortcuts", "account", "users", "server"];
/** Rows of a web section that SettingsPage hides in the browser (they configure this machine's own tabs or the native webview): kept out of search too. */
const WEB_HIDDEN_SETTINGS: ReadonlySet<string> = new Set([
  "shellStartDir",
  "restore",
  "restoreContent",
  "browserUnderlay",
  "browserControl",
  "browserEval",
  "browserExternalInteract",
  "browserPauseOnUser",
  "browserHighlight",
  // Agents: the desktop's own CLI versions, views and local-only switches (the server's agents are in "agentsHost").
  "versions",
  "agentUpdates",
  "agentAutoUpdate",
  "agentUpdateBadge",
  "agentAdapters",
  "agentView",
  "notify-limitReset",
  "agentCalls",
  "accountRotation",
  "autoResume",
  "autoResumeMessage",
  "chatHibernate",
  "spellcheck",
  "spellcheckLanguages",
]);
/** Account pages exist only where there are accounts: the Docker web build. ("users" and "server" are further limited to admins by the nav and the page.) */
const WEB_ONLY_SECTIONS: readonly SettingsSection[] = ["account", "users", "server"];

export const SECTIONS = (Object.keys(SECTION_TITLE_KEYS) as SettingsSection[]).filter((s) => (isWeb ? WEB_SECTIONS.includes(s) : !WEB_ONLY_SECTIONS.includes(s)));

export interface SettingEntry {
  /** Matches the `id` of the row rendered by SettingsPage. */
  id: string;
  section: SettingsSection;
  label: MessageKey;
  desc?: MessageKey;
  /** Extra search terms (both languages) that aren't in the label/description. */
  keywords?: string;
}

/** Every searchable setting. Must stay in step with the rows SettingsPage
 * renders - a row missing here just can't be found by search. */
const ALL_SETTINGS: readonly SettingEntry[] = [
  { id: "language", section: "appearance", label: "settings.language.label", desc: "settings.language.fieldDesc", keywords: "lingua language idioma italiano english traduzione" },
  { id: "theme", section: "appearance", label: "settings.theme.label", desc: "settings.theme.fieldDesc", keywords: "tema theme chiaro scuro light dark colori aspetto" },
  { id: "palette", section: "appearance", label: "settings.palette.label", desc: "settings.palette.desc", keywords: "palette colori colors tema theme accento accent aspetto black white nero bianco ocean ember lavender rose mint graphite nord solarized gruvbox dracula" },
  { id: "terminalPalette", section: "appearance", label: "settings.terminalPalette.label", desc: "settings.terminalPalette.desc", keywords: "terminale terminal separare separate colori colors palette tema theme sfondo background ansi" },
  { id: "contrast", section: "appearance", label: "settings.contrast.label", desc: "settings.contrast.desc", keywords: "contrasto contrast leggibilità readability testo text accessibilità accessibility" },
  { id: "transparency", section: "appearance", label: "settings.transparency.label", desc: "settings.transparency.fieldDesc", keywords: "trasparenza opacità vetro blur glass opacity" },
  { id: "tabOffscreenGlow", section: "appearance", label: "settings.tabOffscreenGlow.label", desc: "settings.tabOffscreenGlow.desc", keywords: "bagliore glow luce light tab schede nascoste hidden scroll agente agent lavoro busy barra" },
  { id: "neverAskFolders", section: "appearance", label: "settings.neverAsk.label", desc: "settings.neverAsk.desc", keywords: "preferiti favorites cartelle folders non chiedere più never ask again striscia strip aggiungi add" },
  { id: "favorites", section: "appearance", label: "settings.header.favorites", desc: "settings.header.favorites.desc", keywords: "header intestazione barra preferiti favorites stella" },
  { id: "zoom", section: "terminal", label: "settings.zoom.label", desc: "settings.zoom.desc", keywords: "zoom font carattere dimensione testo size" },
  { id: "shell", section: "terminal", label: "settings.shell.label", desc: "settings.shell.desc", keywords: "shell powershell cmd bash wsl zsh" },
  { id: "banner", section: "terminal", label: "settings.banner.label", desc: "settings.banner.desc", keywords: "banner logo benvenuto welcome" },
  { id: "newTabPage", section: "terminal", label: "settings.newTabPage.label", desc: "settings.newTabPage.desc", keywords: "nuova tab new tab scheda pagina page preferiti favorites recenti recent comando command riga line iniziale home" },
  { id: "newTabLayout", section: "terminal", label: "settings.newTabLayout.label", desc: "settings.newTabLayout.desc", keywords: "nuova tab new tab layout vetro glass terminale terminal sfondo background immagine image grana grain personalizza customize pagina page" },
  { id: "chatWebImages", section: "terminal", label: "settings.chatWebImages.label", desc: "settings.chatWebImages.desc", keywords: "immagini immagine web internet chat agente agent images image remote url privacy ip rete network tracciamento tracking" },
  { id: "chatMcpIcons", section: "terminal", label: "settings.chatMcpIcons.label", desc: "settings.chatMcpIcons.desc", keywords: "icone icona mcp server connettori connector favicon logo servizi services privacy rete network" },
  { id: "linkPreviews", section: "terminal", label: "settings.linkPreviews.label", desc: "settings.linkPreviews.desc", keywords: "anteprima anteprime preview previews link url chat agente agent privacy rete network" },
  { id: "spellcheck", section: "terminal", label: "settings.spellcheck.label", desc: "settings.spellcheck.desc", keywords: "ortografia ortografico correttore errori grammatica spelling spell check checker grammar typo chat" },
  { id: "spellcheckLanguages", section: "terminal", label: "settings.spellcheckLanguages.label", desc: "settings.spellcheckLanguages.desc", keywords: "ortografia lingua lingue dizionario italiano inglese spelling spell check language languages dictionary english italian" },
  { id: "startDir", section: "startup", label: "settings.startDir.label", desc: "settings.startDir.desc", keywords: "cartella folder directory home percorso path" },
  { id: "shellStartDir", section: "startup", label: "settings.shellStartDir.label", desc: "settings.shellStartDir.desc", keywords: "cartella folder directory shell wsl percorso path" },
  { id: "restore", section: "startup", label: "settings.restore.label", desc: "settings.restore.desc", keywords: "ripristina restore sessione session schede tabs riavvio" },
  { id: "restoreContent", section: "startup", label: "settings.restoreContent.label", desc: "settings.restoreContent.desc", keywords: "ripristina restore contenuto content testo text chat conversazione cronologia history pulito clean" },
  { id: "sidebarMode", section: "explorer", label: "settings.explorer.label", desc: "settings.explorer.fieldDesc", keywords: "sidebar pannello panel fissato flottante docked floating" },
  { id: "explorerOpen", section: "explorer", label: "settings.explorerOpen.label", desc: "settings.explorerOpen.desc", keywords: "click doppio singolo double single cartelle folders" },
  { id: "accountDisplay", section: "account", label: "account.display.label", keywords: "account nome name utente user profilo profile" },
  { id: "accountAgent", section: "account", label: "account.agent.label", desc: "account.agent.desc", keywords: "account agente agent predefinito default chat claude codex" },
  { id: "accountPassword", section: "account", label: "account.password.label", keywords: "account password cambia change sicurezza security" },
  { id: "versions", section: "agents", label: "settings.group.versions", desc: "settings.group.versions.desc", keywords: "aggiornamenti updates versione version versioni versions aggiorna update npm codex claude gemini opencode cline vibe wsl cli installato installed" },
  { id: "agentUpdates", section: "agents", label: "agentUpdates.row.label", desc: "agentUpdates.check", keywords: "aggiornamenti updates controlla check versione version ultima latest nuova new aggiorna tutti update all" },
  { id: "agentAutoUpdate", section: "agents", label: "agentUpdates.auto.label", desc: "agentUpdates.auto.desc", keywords: "aggiornamento automatico automatic update auto aggiorna da solo npm nativo native claude codex" },
  { id: "agentUpdateBadge", section: "agents", label: "agentUpdates.badge.label", desc: "agentUpdates.badge.desc", keywords: "aggiornamenti updates numero badge barra laterale sidebar segnala notify" },
  { id: "agentAdapters", section: "agents", label: "agentUpdates.adapters.label", desc: "agentUpdates.adapters.desc", keywords: "adattatori adapters acp chat claude-agent-acp codex-acp versione version" },
  { id: "agentView", section: "agents", label: "settings.agentView.label", desc: "settings.agentView.desc", keywords: "vista view agente agent chat predefinita default plugin terminale terminal" },
  { id: "agentToolsEnabled", section: "agentTools", label: "settings.agentTools.enabled.label", desc: "settings.agentTools.enabled.desc", keywords: "strumenti agenti agent tools mcp server flowcode chat agente attiva disattiva master" },
  { id: "agentToolsOpen", section: "agentTools", label: "settings.agentTools.open.label", desc: "settings.agentTools.open.desc", keywords: "strumenti agenti agent tools mcp browser anteprima preview apri open pagina page url link" },
  { id: "agentToolsOpenAuto", section: "agentTools", label: "settings.agentTools.openAuto.label", desc: "settings.agentTools.openAuto.desc", keywords: "strumenti agenti agent tools mcp browser apri open permesso permission chiedere ask automatico auto" },
  { id: "agentToolsShellIntegration", section: "agentTools", label: "settings.agentTools.shellIntegration.label", desc: "settings.agentTools.shellIntegration.desc", keywords: "strumenti agenti agent tools mcp terminale terminal wsl shell bash integrazione integration path shim" },
  { id: "agentToolsDelegate", section: "agentTools", label: "settings.agentTools.delegate.label", desc: "settings.agentTools.delegate.desc", keywords: "strumenti agenti agent tools mcp delega delegare delegate delegation orchestratore orchestrator subagent compito task claude codex gemini vibe opencode cline" },
  { id: "agentToolsMessages", section: "agentTools", label: "settings.agentTools.messages.label", desc: "settings.agentTools.messages.desc", keywords: "strumenti agenti agent tools mcp messaggi messages tab comunicare communicate send_message parlare talk claude codex gemini" },
  { id: "agentToolsMessagesAccept", section: "agentTools", label: "settings.agentTools.messages.defaultAccept", desc: "settings.agentTools.messages.defaultAcceptDesc", keywords: "strumenti agenti agent tools messaggi messages consenso consent approva approve chiedi ask sempre always mai never" },
  { id: "agentToolsParallel", section: "agentTools", label: "settings.agentTools.parallel.label", desc: "settings.agentTools.parallel.desc", keywords: "strumenti agenti agent tools deleghe delegate parallelo parallel simultanee concurrent limite limit" },
  { id: "dictationModel", section: "dictation", label: "settings.dictation.model.label", desc: "settings.dictation.model.desc", keywords: "dettatura dictation voce voice microfono microphone whisper modello model scarica download elimina delete offline" },
  { id: "dictationAccel", section: "dictation", label: "settings.dictation.accel.label", keywords: "dettatura dictation voce voice whisper accelerazione acceleration prestazioni performance velocità speed gpu cpu processore vulkan" },
  { id: "dictationGpu", section: "dictation", label: "settings.dictation.gpu.label", desc: "settings.dictation.gpu.desc", keywords: "dettatura dictation voce voice whisper scheda video graphics card gpu nvidia amd radeon integrata dedicata" },
  { id: "dictationLanguage", section: "dictation", label: "settings.dictation.language.label", desc: "settings.dictation.language.desc", keywords: "dettatura dictation voce voice microfono microphone whisper lingua language italiano english automatica" },
  { id: "dictationSpaceTap", section: "dictation", label: "settings.dictation.spaceTap.label", desc: "settings.dictation.spaceTap.desc", keywords: "dettatura dictation voce voice microfono microphone spazio space barra tocco tap scorciatoia shortcut" },
  { id: "dictationSpaceHold", section: "dictation", label: "settings.dictation.spaceHold.label", desc: "settings.dictation.spaceHold.desc", keywords: "dettatura dictation voce voice microfono microphone spazio space barra tieni premuto hold push to talk scorciatoia shortcut" },
  { id: "dictationAutoSend", section: "dictation", label: "settings.dictation.autoSend.label", desc: "settings.dictation.autoSend.desc", keywords: "dettatura dictation voce voice microfono microphone invia subito send automatico automatic auto invio enter messaggio message" },
  { id: "dictationCleanup", section: "dictation", label: "settings.dictation.cleanup.label", desc: "settings.dictation.cleanup.desc", keywords: "dettatura dictation voce voice microfono microphone pulizia pulisci clean cleanup correggi correzione punteggiatura modello model haiku claude codex agente agent" },
  { id: "agentsHost", section: "agents", label: "settings.agentsHost.title", desc: "settings.agentsHost.desc.user", keywords: "agenti server installa install aggiorna update rimuovi remove accedi sign in login accesso claude codex gemini opencode cline vibe versione version" },
  { id: "agentsHostDefault", section: "agents", label: "account.agent.label", desc: "account.agent.desc", keywords: "agente predefinito default agent chat nuova scheda new tab" },
  { id: "notify-done", section: "agents", label: "settings.notifications.done.label", desc: "settings.notifications.done.desc", keywords: "notifiche notifications agente agent claude codex vibe mistral avvisi" },
  { id: "notify-input", section: "agents", label: "settings.notifications.input.label", desc: "settings.notifications.input.desc", keywords: "notifiche notifications agente agent claude codex vibe mistral avvisi permesso permission" },
  { id: "notify-limitReset", section: "agents", label: "settings.notifications.limitReset.label", desc: "settings.notifications.limitReset.desc", keywords: "notifiche notifications limite limit reset sessione session utilizzo usage claude codex 5 ore hours" },
  { id: "notify-exited", section: "agents", label: "settings.notifications.exited.label", desc: "settings.notifications.exited.desc", keywords: "notifiche notifications agente agent claude codex vibe mistral avvisi chiuso closed" },
  { id: "agentCalls", section: "agents", label: "settings.calls.label", desc: "settings.calls.desc", keywords: "chiamate calls fumetto bubble scheda tab agente agent permesso domanda notifiche notifications" },
  { id: "accountRotation", section: "agents", label: "settings.accountRotation.label", desc: "settings.accountRotation.description", keywords: "cambia account limite rotazione rotation switch account limit profilo profile multi account" },
  { id: "autoResume", section: "agents", label: "settings.autoResume.label", desc: "settings.autoResume.description", keywords: "ripresa automatica auto resume riprendi continua limite limit reset sessione session claude codex" },
  { id: "autoResumeMessage", section: "agents", label: "settings.autoResume.message", keywords: "ripresa automatica auto resume messaggio message testo text continua continue" },
  { id: "chatHibernate", section: "agents", label: "settings.chatHibernate.label", desc: "settings.chatHibernate.desc", keywords: "ibernazione hibernate hibernation memoria memory ram inattiva idle chat sospendi sleep minuti minutes" },
  { id: "browserLocal", section: "browser", label: "settings.browser.local.label", desc: "settings.browser.local.desc", keywords: "browser anteprima preview link url localhost server iframe server locali local servers sviluppo dev porta port 127.0.0.1" },
  { id: "browserArtifacts", section: "browser", label: "settings.browser.artifacts.label", desc: "settings.browser.artifacts.desc", keywords: "browser anteprima preview link url localhost server iframe artefatti artifacts html svg pdf immagini images file agente agent chat" },
  { id: "browserExternal", section: "browser", label: "settings.browser.external.label", desc: "settings.browser.external.desc", keywords: "browser anteprima preview link url localhost server siti esterni external sites web embed conferma confirm sistema system" },
  { id: "browserUnderlay", section: "browser", label: "settings.browser.underlay.label", desc: "settings.browser.underlay.desc", keywords: "browser pagina sotto interfaccia underlay menu sopra over page trasparente transparent sperimentale experimental linux mac macos" },
  { id: "browserAutoOpen", section: "browser", label: "settings.browser.autoOpen.label", desc: "settings.browser.autoOpen.desc", keywords: "browser anteprima preview link url localhost server iframe apri automatico auto open avvio start server terminale terminal pannello panel" },
  { id: "browserAutoReload", section: "browser", label: "settings.browser.autoReload.label", desc: "settings.browser.autoReload.desc", keywords: "browser anteprima preview link url localhost server iframe ricarica reload automatica auto aggiorna refresh artefatti artifacts modifica file" },
  { id: "browserScripts", section: "browser", label: "settings.browser.scripts.label", desc: "settings.browser.scripts.desc", keywords: "browser anteprima preview link url localhost server iframe script javascript artefatti artifacts sandbox isolati sicurezza security" },
  { id: "browserControl", section: "browser", label: "settings.browser.control.label", desc: "settings.browser.control.desc", keywords: "browser agente agent controllo control automazione playwright click snapshot screenshot permesso consenso" },
  { id: "browserEval", section: "browser", label: "settings.browser.eval.label", desc: "settings.browser.eval.desc", keywords: "browser agente agent controllo control automazione playwright click snapshot screenshot permesso consenso" },
  { id: "browserExternalInteract", section: "browser", label: "settings.browser.externalInteract.label", desc: "settings.browser.externalInteract.desc", keywords: "browser agente agent controllo control automazione playwright click snapshot screenshot permesso consenso" },
  { id: "browserPauseOnUser", section: "browser", label: "settings.browser.pauseOnUser.label", desc: "settings.browser.pauseOnUser.desc", keywords: "browser agente agent controllo control automazione playwright click snapshot screenshot permesso consenso" },
  { id: "browserHighlight", section: "browser", label: "settings.browser.highlight.label", desc: "settings.browser.highlight.desc", keywords: "browser agente agent controllo control automazione playwright click snapshot screenshot permesso consenso" },
  { id: "remoteAccess", section: "remote",label: "settings.remote.label", desc: "settings.remote.desc", keywords: "accesso remoto remote access telefono phone mobile cellulare qr collega pair dispositivi devices revoca revoke" },
  { id: "remoteApp", section: "remote",label: "settings.remote.appLabel", desc: "settings.remote.appDesc", keywords: "app android apk scarica download installa install telefono phone mobile cellulare qr" },
  { id: "remoteDevices", section: "remote",label: "settings.remote.devices", keywords: "accesso remoto remote access telefono phone dispositivi devices collega pair qr revoca revoke" },
  { id: "remoteRelay", section: "remote", label: "settings.remote.relay.label", desc: "settings.remote.relay.desc", keywords: "relay server proprio own self hosted iroh riserva backup link token connessione connection percorso path" },
  { id: "remoteLan", section: "remote", label: "settings.remote.lan.label", desc: "settings.remote.lan.desc", keywords: "rete locale local network lan discovery scoperta offline senza internet" },
  { id: "hostSelectorAlways", section: "remote", label: "remoteHosts.always.label", desc: "remoteHosts.always.desc", keywords: "selettore selector pc header intestazione mostra show nascondi hide barra" },
  { id: "remoteHosts", section: "remote", label: "remoteHosts.label", desc: "remoteHosts.desc", keywords: "altri pc other computers collega connect pair remoto remote host selettore selector disconnetti disconnect rimuovi remove" },
  { id: "features", section: "funzionalita", label: "settings.section.features", desc: "settings.section.features.desc", keywords: "plugin funzionalità features barra rapida quick bar shortcuts scorciatoie importa crea" },
  { id: "profiles", section: "profiles", label: "settings.section.profiles", desc: "settings.section.profiles.desc", keywords: "profili profiles account login accedi accesso multi utente claude codex vibe mistral cartella config" },
  { id: "version", section: "info", label: "settings.group.version", desc: "settings.version.copyDesc", keywords: "versione version copia copy" },
  { id: "updates", section: "info", label: "settings.updates.label", desc: "settings.updates.desc", keywords: "aggiornamenti updates aggiorna upgrade" },
  { id: "reportProblem", section: "info", label: "settings.reportProblem.label", desc: "settings.reportProblem.desc", keywords: "segnala problema report bug issue blocco hang crash log dump diagnostica diagnostics pacchetto zip" },
  { id: "diagnosticFiles", section: "info", label: "settings.diagFiles.label", desc: "settings.diagFiles.desc", keywords: "segnala problema report bug issue blocco hang crash log dump diagnostica diagnostics pacchetto zip" },
  { id: "configDir", section: "info", label: "settings.configDir.label", desc: "settings.configDir.desc", keywords: "configurazione config cartella folder json manutenzione" },
  { id: "gpu", section: "info", label: "settings.gpu.label", desc: "settings.gpu.desc", keywords: "gpu accelerazione hardware acceleration scheda video graphics glitch grafica rendering driver" },
  { id: "reset", section: "info", label: "settings.reset.label", desc: "settings.reset.desc", keywords: "ripristina reset default predefinite manutenzione" },
  { id: "credits", section: "info", label: "settings.group.credits", desc: "settings.credits.desc", keywords: "crediti credits librerie libraries open source licenze" },
  { id: "shortcutsGuide", section: "shortcuts", label: "shortcuts.guide.label", desc: "shortcuts.guide.settingsDesc", keywords: "scorciatoie shortcuts tastiera keyboard guida guide aiuto help combinazioni hotkey" },
  { id: "shortcutsResetAll", section: "shortcuts", label: "shortcuts.resetAll.label", desc: "shortcuts.resetAll.desc", keywords: "scorciatoie shortcuts ripristina reset predefinite default" },
  ...SHORTCUT_ACTIONS.map((action): SettingEntry => ({
    id: `shortcut-${action}`,
    section: "shortcuts",
    label: `shortcuts.action.${action}`,
    keywords: "scorciatoie shortcuts tastiera keyboard combinazione hotkey tab terminale terminal",
  })),
];

/** Rows that exist only in the web build (the server's agents). */
const WEB_ONLY_SETTINGS: ReadonlySet<string> = new Set(["agentsHost", "agentsHostDefault"]);

export const SETTINGS_INDEX: readonly SettingEntry[] = ALL_SETTINGS.filter((e) => (isWeb ? !WEB_HIDDEN_SETTINGS.has(e.id) : !WEB_ONLY_SETTINGS.has(e.id)));
