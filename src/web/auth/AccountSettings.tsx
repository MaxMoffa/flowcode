import { useCallback, useEffect, useState } from "react";
import { AGENT_CLIS, CLI_INFO } from "../../agents/cliInfo";
import { t, useI18n } from "../../i18n";
import { SettingRow, SettingsGroup } from "../../settings/SettingsControls";
import { AuthError, changePassword, closeSession, listSessions, MIN_PASSWORD, patchMe, type SessionRow } from "./authApi";
import { getAuth, setAuth, useAuthUser } from "./authStore";
import { UserAvatar } from "./UserAvatar";
import { SessionsList } from "./SessionsList";
import "./account.css";

/** Settings › Account (everyone): display name, default agent, password, own sessions. */
export function AccountSettings() {
  useI18n();
  const user = useAuthUser();
  const [display, setDisplay] = useState(user?.display ?? "");
  const [saved, setSaved] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [pwMessage, setPwMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);

  const reload = useCallback(() => {
    listSessions().then((rows) => setSessions(rows.filter((r) => r.user === getAuth().user?.name)), () => setSessions([]));
  }, []);
  useEffect(reload, [reload]);

  if (!user) return null;

  async function saveDisplay() {
    const value = display.trim();
    if (!value || value === user?.display) return;
    try {
      const updated = await patchMe({ display: value });
      setAuth(updated, getAuth().host);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1500);
    } catch {
      setDisplay(user?.display ?? "");
    }
  }

  async function pickAgent(agent: string) {
    try {
      setAuth(await patchMe({ defaultAgent: agent }), getAuth().host);
    } catch {
      // unchanged: the highlighted agent stays the old one
    }
  }

  async function savePassword() {
    setPwMessage(null);
    if (next.length < MIN_PASSWORD) return setPwMessage({ ok: false, text: t("auth.error.weak") });
    if (next !== repeat) return setPwMessage({ ok: false, text: t("auth.password.mismatch") });
    try {
      await changePassword(current, next);
      setCurrent("");
      setNext("");
      setRepeat("");
      setPwMessage({ ok: true, text: t("account.password.changed") });
    } catch (e) {
      const code = e instanceof AuthError ? e.code : "";
      setPwMessage({ ok: false, text: code === "invalid" ? t("auth.error.currentWrong") : code === "weak" ? t("auth.error.weak") : t("auth.setup.failed") });
    }
  }

  return (
    <>
      <SettingsGroup title={t("account.profile")}>
        <SettingRow id="accountDisplay" label={t("account.display.label")} desc={t("account.display.desc", { user: user.name })}>
          <div className="account-inline">
            <UserAvatar name={user.name} display={user.display} size={28} />
            <input
              className="settings-text-input"
              value={display}
              maxLength={48}
              aria-label={t("account.display.label")}
              onChange={(e) => setDisplay(e.target.value)}
              onBlur={() => void saveDisplay()}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
            {saved && <span className="settings-field-hint">{t("account.saved")}</span>}
          </div>
        </SettingRow>
        <SettingRow id="accountAgent" label={t("account.agent.label")} desc={t("account.agent.desc")} stacked>
          <div className="settings-choice-row">
            {AGENT_CLIS.map((cli) => (
              <button key={cli} type="button" className={"settings-choice" + (user.defaultAgent === cli ? " is-active" : "")} onClick={() => void pickAgent(cli)}>
                {CLI_INFO[cli].name}
              </button>
            ))}
          </div>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title={t("account.password.title")}>
        <SettingRow id="accountPassword" label={t("account.password.label")} desc={t("auth.password.min", { n: MIN_PASSWORD })} stacked>
          <form
            className="account-form"
            onSubmit={(e) => {
              e.preventDefault();
              void savePassword();
            }}
          >
            <input className="settings-text-input" type="password" autoComplete="current-password" placeholder={t("auth.password.current")} aria-label={t("auth.password.current")} value={current} onChange={(e) => setCurrent(e.target.value)} />
            <input className="settings-text-input" type="password" autoComplete="new-password" placeholder={t("auth.password.new")} aria-label={t("auth.password.new")} value={next} onChange={(e) => setNext(e.target.value)} />
            <input className="settings-text-input" type="password" autoComplete="new-password" placeholder={t("auth.password.repeat")} aria-label={t("auth.password.repeat")} value={repeat} onChange={(e) => setRepeat(e.target.value)} />
            <div className="account-form-actions">
              <button type="submit" className="settings-choice is-primary" disabled={!current || !next || !repeat}>
                {t("account.password.change")}
              </button>
              {pwMessage && (
                <span className={"settings-field-hint" + (pwMessage.ok ? "" : " is-error")} role="status">
                  {pwMessage.text}
                </span>
              )}
            </div>
          </form>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title={t("account.sessions.title")} desc={t("account.sessions.desc")}>
        <SessionsList
          sessions={sessions}
          showUser={false}
          onClose={(id) => void closeSession(id).then(reload, reload)}
        />
      </SettingsGroup>
    </>
  );
}
