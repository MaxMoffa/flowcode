import { useEffect, useState, type FormEvent } from "react";
import { t, useI18n } from "../../i18n";
import { AuthError, type HostBrief } from "./authApi";
import "./auth.css";

/** The line under the host's name: "Docker · v0.48.0 · a3f9c2". */
export function hostLine(host: Pick<HostBrief, "version" | "shortId">): string {
  return ["Docker", host.version ? `v${host.version}` : "", host.shortId].filter(Boolean).join(" · ");
}

interface Props {
  host: HostBrief;
  /** `page`: fills the browser window. `dialog`: the same split inside a dialog (the desktop app's connect flow). */
  variant: "page" | "dialog";
  /** Throws an `AuthError` (`invalid`, `disabled`, `rate`) when the server refuses. */
  onSubmit: (name: string, password: string) => Promise<void>;
  /** Shown instead of the host's online line when the host is known to be unreachable (desktop). */
  onCancel?: () => void;
}

/** The split sign-in: the machine on the left (name, version, online), the form on the right. On a narrow window the left panel is a band on top. */
export function LoginSplit({ host, variant, onSubmit, onCancel }: Props) {
  useI18n();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AuthError | null>(null);
  const [left, setLeft] = useState(0);

  // "Too many attempts": the button waits out the server's cool-down.
  useEffect(() => {
    if (left <= 0) return;
    const id = setTimeout(() => setLeft((s) => s - 1), 1000);
    return () => clearTimeout(id);
  }, [left]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || left > 0 || !name.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(name.trim().toLowerCase(), password);
    } catch (err) {
      const refused = err instanceof AuthError ? err : new AuthError("network", 0);
      setError(refused);
      if (refused.code === "rate") setLeft(Math.max(1, Math.ceil(refused.retryAfterSecs ?? 30)));
      if (refused.code === "invalid") setPassword("");
    } finally {
      setBusy(false);
    }
  }

  const message = error
    ? error.code === "invalid"
      ? t("auth.login.invalid")
      : error.code === "disabled"
        ? t("auth.login.disabled")
        : error.code === "rate"
          ? t("auth.login.rate", { s: left })
          : t("auth.login.network")
    : null;

  return (
    <div className={"auth-split is-" + variant}>
      <div className="auth-brand">
        <div className="auth-logo">flowcode</div>
        <div className="auth-hostline">
          <b className="auth-hostname">{host.name}</b>
          <span className="auth-muted">{hostLine(host)}</span>
          <span className="auth-online">● {t("auth.login.online")}</span>
        </div>
      </div>
      <div className="auth-form-side">
        <form className="auth-form" onSubmit={(e) => void submit(e)}>
          <h1 className="auth-title">{t("auth.login.title")}</h1>
          <p className="auth-muted">{t("auth.login.subtitle")}</p>
          <label className="auth-field">
            <span>{t("auth.field.user")}</span>
            <input className="settings-text-input" value={name} autoFocus autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username" onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="auth-field">
            <span>{t("auth.field.password")}</span>
            <input className="settings-text-input" type="password" value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
          </label>
          {message && (
            <div className="auth-error" role="alert">
              {message}
            </div>
          )}
          <button type="submit" className="settings-choice is-primary auth-submit" disabled={busy || left > 0 || !name.trim() || !password}>
            {t("auth.login.submit")}
          </button>
          {onCancel && (
            <button type="button" className="settings-choice auth-cancel" onClick={onCancel}>
              {t("common.cancel")}
            </button>
          )}
          <p className="auth-note">
            {t("auth.login.recovery")} <code>flowcode user reset {name.trim().toLowerCase() || "<user>"}</code>
          </p>
        </form>
      </div>
    </div>
  );
}
