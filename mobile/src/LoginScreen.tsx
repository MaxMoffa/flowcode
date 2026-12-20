// Sign-in for a host with accounts (a Docker host): shown in place of the app while the connection answers
// `login_required`. Same split as the desktop and web login: the machine in a band on top, the form under it.
import { useEffect, useState, type FormEvent } from "react";
import { ComputerSwitcher } from "./ComputerSwitcher";
import { tapFeedback } from "./haptics";
import { t } from "./i18n";
import { MonitorIcon } from "./icons";
import logo from "./assets/flowcode-icon.svg";
import { loginFailure, type LoginFailure } from "./loginErrors";
import { login, useRemoteSelector } from "./remote";
import "./login.css";

export function LoginScreen({ hostName, onAddComputer }: { hostName?: string; onAddComputer: () => void }) {
  const version = useRemoteSelector((s) => s.host?.appVersion);
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<LoginFailure | null>(null);
  const [left, setLeft] = useState(0);
  const [switcher, setSwitcher] = useState(false);

  // "Too many attempts": the button waits out the host's cool-down.
  useEffect(() => {
    if (left <= 0) return;
    const id = setTimeout(() => setLeft((s) => s - 1), 1000);
    return () => clearTimeout(id);
  }, [left]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || left > 0 || !user.trim() || !password) return;
    tapFeedback();
    setBusy(true);
    setFailure(null);
    try {
      // On success the core connects and this screen goes away on its own.
      await login(user.trim(), password);
    } catch (err) {
      const f = loginFailure(err);
      setFailure(f);
      if (f.code === "rate") setLeft(f.retryAfter ?? 30);
      if (f.code === "invalid") setPassword("");
      setBusy(false);
    }
  }

  const message = failure
    ? failure.code === "invalid"
      ? t("loginInvalid")
      : failure.code === "disabled"
        ? t("loginDisabled")
        : failure.code === "rate"
          ? t("loginRate", { s: left })
          : t("loginNetwork")
    : null;

  return (
    <div className="screen pair login">
      <div className="hm-aurora" aria-hidden="true" />
      <div className="lg-band">
        <img className="lg-logo" src={logo} alt="" />
        <div className="lg-host">
          <b>{hostName ?? t("reconHostFallback")}</b>
          <small>{["Docker", version ? `v${version}` : ""].filter(Boolean).join(" · ")}</small>
        </div>
        <span className="lg-online">
          <i className="dot on" />
          {t("onlineShort")}
        </span>
      </div>
      <form className="stack lg-form" onSubmit={(e) => void submit(e)}>
        <div className="lg-head">
          <h1>{t("loginTitle")}</h1>
          <p className="muted">{t("loginSubtitle")}</p>
        </div>
        <label className="field">
          <span>{t("loginUser")}</span>
          <input value={user} onChange={(e) => setUser(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username" enterKeyHint="next" />
        </label>
        <label className="field">
          <span>{t("loginPassword")}</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" enterKeyHint="go" />
        </label>
        {message && (
          <div className="error" role="alert">
            {message}
          </div>
        )}
        <button type="submit" className="btn primary big" disabled={busy || left > 0 || !user.trim() || !password}>
          {busy ? t("loginBusy") : t("loginSubmit")}
        </button>
        <p className="lg-note">{t("loginForgot")}</p>
        <button type="button" className="btn ghost" onClick={() => setSwitcher(true)}>
          <MonitorIcon /> {t("linkOther")}
        </button>
      </form>
      <div hidden>
        <ComputerSwitcher hostName={hostName} onAdd={onAddComputer} open={switcher} onOpenChange={setSwitcher} />
      </div>
    </div>
  );
}
