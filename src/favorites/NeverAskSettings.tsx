import { useSyncExternalStore } from "react";
import { useI18n } from "../i18n";
import { SettingsGroup } from "../settings/SettingsControls";
import { askAgain, neverAskFolders, subscribeNeverAsk } from "./neverAsk";
import "./never-ask-settings.css";

/** The folders the add-folder strip stopped asking about ("✕" on the strip): each can be given back here. */
export function NeverAskSettings() {
  const { t } = useI18n();
  const folders = useSyncExternalStore(subscribeNeverAsk, neverAskFolders, neverAskFolders);
  return (
    <SettingsGroup id="neverAskFolders" title={t("settings.neverAsk.label")} desc={t("settings.neverAsk.desc")}>
      <div className="never-ask-list">
        {folders.length === 0 && <span className="never-ask-empty">{t("settings.neverAsk.empty")}</span>}
        {folders.map((path) => (
          <span key={path} className="never-ask-chip" title={path}>
            <span className="never-ask-path">{path}</span>
            <button type="button" className="never-ask-remove" aria-label={t("settings.neverAsk.again", { path })} onClick={() => askAgain(path)}>
              <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </span>
        ))}
      </div>
    </SettingsGroup>
  );
}
