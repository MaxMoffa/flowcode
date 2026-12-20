import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useContextMenu } from "../../context-menu/ContextMenuContext";
import { useConfirmChoice, useConfirmDialog } from "../../dialog/ConfirmDialogContext";
import { useExitGhost } from "../../hooks/useExitGhost";
import { t, useI18n } from "../../i18n";
import { useRelativeTime } from "../../newtab/useRelativeTime";
import { SettingsGroup } from "../../settings/SettingsControls";
import { AuthError, closeSession, createUser, deleteUser, deriveUsername, listSessions, listUsers, patchUser, USERNAME_RE, type Role, type SessionRow, type UserRow } from "./authApi";
import { useAuthUser } from "./authStore";
import { SessionsList } from "./SessionsList";
import { UserAvatar } from "./UserAvatar";
import "../../dialog/modal.css";
import "./account.css";

/** "2.1 GB" / "640 MB" for a home's size. */
export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} kB`;
  return `${n} B`;
}

/** A password the server made up, shown once, with a copy button. */
function SecretDialog({ title, user, password, onClose }: { title: string; user: string; password: string; onClose: () => void }) {
  const exitRef = useExitGhost<HTMLDivElement>();
  const [copied, setCopied] = useState(false);
  return createPortal(
    <div ref={exitRef} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel account-dialog" role="dialog" aria-modal="true" aria-label={title}>
        <div className="account-dialog-title">{title}</div>
        <span className="settings-field-hint">{t("users.temp.hint", { user })}</span>
        <div className="account-secret">
          <small>{t("users.temp.label")}</small>
          <b className="account-secret-value is-code">{password}</b>
          <button
            type="button"
            className="settings-choice"
            onClick={() => void navigator.clipboard.writeText(password).then(() => setCopied(true), () => {})}
          >
            {copied ? t("common.copied") : t("account.pair.copyCode")}
          </button>
        </div>
        <span className="settings-field-hint">{t("users.temp.once")}</span>
        <div className="account-dialog-actions">
          <button type="button" className="settings-choice is-primary" onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function NewUserDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (user: string, tempPassword: string) => void }) {
  useI18n();
  const exitRef = useExitGhost<HTMLDivElement>();
  const [display, setDisplay] = useState("");
  const [name, setName] = useState("");
  const [edited, setEdited] = useState(false);
  const [role, setRole] = useState<Role>("user");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const valid = display.trim().length > 0 && USERNAME_RE.test(name);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const { tempPassword } = await createUser({ name, display: display.trim(), role });
      onCreated(name, tempPassword);
    } catch (err) {
      const code = err instanceof AuthError ? err.code : "";
      setProblem(code === "exists" ? t("users.new.exists") : code === "name" ? t("auth.error.name") : t("auth.setup.failed"));
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div ref={exitRef} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal-panel account-dialog" role="dialog" aria-modal="true" aria-label={t("users.new.title")} onSubmit={(e) => void submit(e)}>
        <div className="account-dialog-title">{t("users.new.title")}</div>
        <label className="auth-field">
          <span>{t("auth.field.display")}</span>
          <input
            className="settings-text-input"
            value={display}
            autoFocus
            maxLength={48}
            onChange={(e) => {
              setDisplay(e.target.value);
              if (!edited) setName(deriveUsername(e.target.value));
            }}
          />
        </label>
        <label className="auth-field">
          <span>{t("auth.field.user")}</span>
          <input
            className="settings-text-input"
            value={name}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => {
              setName(e.target.value.toLowerCase());
              setEdited(true);
            }}
          />
        </label>
        {name && !USERNAME_RE.test(name) && <span className="settings-field-hint is-error">{t("auth.setup.usernameRule")}</span>}
        <div className="auth-field">
          <span>{t("users.role")}</span>
          <div className="settings-choice-row">
            {(["user", "admin"] as const).map((r) => (
              <button key={r} type="button" className={"settings-choice" + (role === r ? " is-active" : "")} onClick={() => setRole(r)}>
                {r === "admin" ? t("account.role.admin.long") : t("account.role.user.long")}
              </button>
            ))}
          </div>
        </div>
        <span className="settings-field-hint">{t("users.new.hint")}</span>
        {problem && (
          <span className="settings-field-hint is-error" role="alert">
            {problem}
          </span>
        )}
        <div className="account-dialog-actions">
          <button type="button" className="settings-choice" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="settings-choice is-primary" disabled={!valid || busy}>
            {t("users.new.create")}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

/** Settings › Utenti (admin): the host's accounts and every active browser session. The admin sees how much disk a home uses, never its files. */
export function UsersSettings() {
  useI18n();
  const me = useAuthUser();
  const relative = useRelativeTime();
  const { show } = useContextMenu();
  const choose = useConfirmChoice();
  const confirm = useConfirmDialog();
  const [users, setUsers] = useState<UserRow[] | null>(null);
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ title: string; user: string; password: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const reload = useCallback(() => {
    listUsers().then(setUsers, () => setUsers([]));
    listSessions().then(setSessions, () => setSessions([]));
  }, []);
  useEffect(reload, [reload]);

  if (me?.role !== "admin") return <div className="account-empty">{t("users.adminOnly")}</div>;

  const refused = (e: unknown) => {
    const code = e instanceof AuthError ? e.code : "";
    setProblem(code === "last-admin" ? t("users.error.lastAdmin") : code === "self" ? t("users.error.self") : t("auth.setup.failed"));
  };

  async function remove(u: UserRow) {
    const pick = await choose({
      title: t("users.delete.title", { name: u.display }),
      message: t("users.delete.message", { user: u.name }),
      confirmLabel: t("users.delete.withHome"),
      alternativeLabel: t("users.delete.keepHome"),
      danger: true,
    });
    if (pick === "cancel") return;
    try {
      await deleteUser(u.name, pick === "confirm" ? "delete" : "keep");
      reload();
    } catch (e) {
      refused(e);
    }
  }

  function menu(e: React.MouseEvent<HTMLElement>, u: UserRow) {
    const rect = e.currentTarget.getBoundingClientRect();
    const self = u.name === me?.name;
    const run = (p: Promise<unknown>) => void p.then(reload, refused);
    show(rect.right - 200, rect.bottom + 4, [
      {
        label: t("users.menu.reset"),
        onSelect: () =>
          void confirm({ title: t("users.menu.reset"), message: t("users.reset.confirm", { user: u.name }), confirmLabel: t("users.menu.reset") }).then((ok) => {
            if (ok) void patchUser(u.name, { resetPassword: true }).then((r) => r.tempPassword && setSecret({ title: t("users.menu.reset"), user: u.name, password: r.tempPassword }), refused);
          }),
      },
      { label: u.role === "admin" ? t("users.menu.makeUser") : t("users.menu.makeAdmin"), onSelect: () => run(patchUser(u.name, { role: u.role === "admin" ? "user" : "admin" })) },
      ...(self ? [] : [{ label: u.disabled ? t("users.menu.enable") : t("users.menu.disable"), title: u.disabled ? undefined : t("users.menu.disableHint"), onSelect: () => run(patchUser(u.name, { disabled: !u.disabled })) }]),
      { label: "sep-del", separator: true },
      ...(self ? [] : [{ label: t("users.menu.delete"), danger: true, onSelect: () => void remove(u) }]),
    ]);
  }

  return (
    <>
      <SettingsGroup title={t("users.title")}>
        <div className="account-toolbar">
          <span className="settings-field-hint">{t("users.count", { n: users?.length ?? 0 })}</span>
          <button type="button" className="settings-choice is-primary" onClick={() => setAdding(true)}>
            ＋ {t("users.new.button")}
          </button>
        </div>
        {problem && (
          <div className="settings-field-hint is-error account-problem" role="alert">
            {problem}
          </div>
        )}
        {users === null && <div className="account-empty">{t("account.loading")}</div>}
        {users?.map((u) => {
          const detail = [
            `/home/${u.name}`,
            u.name === me?.name ? t("users.you") : "",
            u.online ? t("users.online") : u.lastLoginAt ? relative(u.lastLoginAt) : t("users.neverSignedIn"),
            u.homeBytes != null ? formatBytes(u.homeBytes) : "",
          ].filter(Boolean);
          return (
            <div key={u.name} className={"account-row" + (u.disabled ? " is-off" : "")}>
              <UserAvatar name={u.name} display={u.display} size={30} />
              <div className="account-row-text">
                <div className="account-row-title">
                  <b>{u.display}</b>
                  {u.disabled ? <span className="account-badge is-gray">{t("users.badge.disabled")}</span> : <span className={"account-badge" + (u.role === "admin" ? "" : " is-gray")}>{u.role === "admin" ? t("account.role.admin") : t("account.role.user")}</span>}
                </div>
                <div className="account-row-sub">{detail.join(" · ")}</div>
              </div>
              <button type="button" className="settings-choice account-kebab" aria-haspopup="menu" aria-label={t("users.menu.title", { name: u.display })} onClick={(e) => menu(e, u)}>
                ⋯
              </button>
            </div>
          );
        })}
      </SettingsGroup>

      <SettingsGroup title={t("users.sessions")}>
        <SessionsList sessions={sessions} showUser onClose={(id) => void closeSession(id).then(reload, reload)} />
      </SettingsGroup>

      {adding && (
        <NewUserDialog
          onClose={() => setAdding(false)}
          onCreated={(user, password) => {
            setAdding(false);
            setSecret({ title: t("users.new.title"), user, password });
            reload();
          }}
        />
      )}
      {secret && <SecretDialog {...secret} onClose={() => setSecret(null)} />}
    </>
  );
}
