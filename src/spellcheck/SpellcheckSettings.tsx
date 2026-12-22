import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../i18n";
import { isWindowsPlatform } from "../lib/path";
import { SettingRow, Switch } from "../settings/SettingsControls";
import { activeLanguages, refreshSpellLanguages, setSpellcheckEnabled, setSpellcheckLanguages, useSpellState } from "./spellcheck";
import "./spellcheck.css";

/** "it-IT" → "Italiano (Italia)", in the UI's language. */
function languageName(tag: string, ui: string): string {
  try {
    const name = new Intl.DisplayNames([ui], { type: "language" }).of(tag) ?? tag;
    return name.charAt(0).toLocaleUpperCase(ui) + name.slice(1);
  } catch {
    return tag;
  }
}

/** The chat's spell checking: on/off and its languages. */
export function SpellcheckSettings() {
  const { t, language } = useI18n();
  const state = useSpellState();
  const active = activeLanguages(state);

  // Back from the system's settings, a language may be there that wasn't.
  useEffect(() => {
    const refresh = () => void refreshSpellLanguages();
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  const toggle = (tag: string) => {
    const next = active.includes(tag) ? active.filter((l) => l !== tag) : [...active, tag];
    // The last one stays: the switch above turns checking off.
    if (next.length > 0) setSpellcheckLanguages(next);
  };

  return (
    <>
      <SettingRow id="spellcheck" label={t("settings.spellcheck.label")} desc={t("settings.spellcheck.desc")}>
        <Switch
          checked={state.enabled}
          onChange={setSpellcheckEnabled}
          label={t("settings.spellcheck.label")}
          stateLabels={[t("settings.on"), t("settings.off")]}
        />
      </SettingRow>
      {state.enabled && (
        <SettingRow id="spellcheckLanguages" stacked label={t("settings.spellcheckLanguages.label")} desc={t("settings.spellcheckLanguages.desc")}>
          <div className="spell-languages" role="group" aria-label={t("settings.spellcheckLanguages.label")}>
            {state.available?.map((tag) => (
              <button key={tag} type="button" className="spell-language" aria-pressed={active.includes(tag)} onClick={() => toggle(tag)}>
                {languageName(tag, language)}
              </button>
            ))}
          </div>
          {state.available?.length === 0 && <p className="spell-languages-note">{t("settings.spellcheckLanguages.empty")}</p>}
          {isWindowsPlatform() && (
            <p className="spell-languages-note">
              {t("settings.spellcheckLanguages.windows")}
              <button type="button" onClick={() => void invoke("spell_open_language_settings").catch(() => {})}>
                {t("settings.spellcheckLanguages.windowsAdd")}
              </button>
            </p>
          )}
        </SettingRow>
      )}
    </>
  );
}
