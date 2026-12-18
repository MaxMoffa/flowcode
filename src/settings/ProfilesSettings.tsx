import { useExitGhost } from "../hooks/useExitGhost";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../i18n";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { useContextMenu } from "../context-menu/ContextMenuContext";
import "../dialog/modal.css";
import { CLI_INFO, defaultCliStatus, type AgentCli } from "../agents/cliInfo";
import { agentCliIcon } from "../plugins/icons";
import {
  accountText,
  createProfile,
  deleteProfile,
  addProfileAccount,
  logoutProfile,
  removeProfileAccount,
  setProfileEntries,
  updateProfile,
  useProfiles,
  type ProfileEntry,
  type ProfileInfo,
} from "../profiles/profiles";
import { useAvailableClis } from "../agents/useAvailableClis";
import { settingDomId, Switch } from "./SettingsControls";

/** Preset colours offered for a profile's badge; the first is the default. */
const PROFILE_COLORS = ["#4f8cff", "#22c55e", "#f59e0b", "#ef4444", "#a855f7", "#14b8a6", "#ec4899", "#64748b"];

function ColorPicker({ value, onChange, label }: { value: string; onChange: (color: string) => void; label: string }) {
  return (
    <div className="profiles-colors" role="radiogroup" aria-label={label}>
      {PROFILE_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={value === color}
          aria-label={color}
          className={"profiles-color" + (value === color ? " is-active" : "")}
          style={{ background: color }}
          onClick={() => onChange(color)}
        />
      ))}
    </div>
  );
}

/** `cardError` key of the default profile's card. */
const DEFAULT_CARD = "";

/** What `ProfileClis` asks of its page. `ref` is an entry's profile ref (null = the default profile's main account). */
interface ProfileCliActions {
  onLogin?: (ref: string | null, cli: AgentCli) => void;
  onLogout: (entry: ProfileEntry) => void;
  onRemove: (entry: ProfileEntry) => void;
  onReorder: (entries: ProfileEntry[]) => void;
  onRotate: (entry: ProfileEntry, rotate: boolean) => void;
  onAdd: (cli: AgentCli) => void;
}

const entryKey = (e: ProfileEntry) => `${e.cli}:${e.account}`;

/** One profile's accounts as a flat ordered list (the order rotation follows
 * at a usage limit): drag to reorder, a rotation switch, sign in/out, remove;
 * and a "+" menu to add an account of any installed agent. */
function ProfileClis({ entries, onLogin, onLogout, onRemove, onReorder, onRotate, onAdd }: { entries: ProfileEntry[] } & ProfileCliActions) {
  const { t } = useI18n();
  const { show } = useContextMenu();
  const installed = useAvailableClis();
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);

  function drop(targetKey: string) {
    const from = entries.findIndex((e) => entryKey(e) === dragKey);
    const to = entries.findIndex((e) => entryKey(e) === targetKey);
    setDragKey(null);
    setOverKey(null);
    if (from < 0 || to < 0 || from === to) return;
    const next = entries.slice();
    next.splice(to, 0, next.splice(from, 1)[0]);
    onReorder(next);
  }

  return (
    <div className="profiles-clis">
      {entries.length === 0 && <p className="profiles-clis-empty">{t("settings.profiles.noAgents")}</p>}
      {entries.map((entry) => {
        const key = entryKey(entry);
        const account = accountText(entry.ident, t("profiles.apiKey"), true);
        return (
          <div
            key={key}
            className={"profiles-cli" + (entry.logged_in ? "" : " is-off") + (dragKey === key ? " is-dragging" : "") + (overKey === key && dragKey !== key ? " is-over" : "")}
            onDragOver={(e) => {
              if (!dragKey) return;
              e.preventDefault();
              setOverKey(key);
            }}
            onDrop={(e) => {
              e.preventDefault();
              drop(key);
            }}
          >
            <span
              className="profiles-cli-grip"
              draggable
              title={t("settings.profiles.drag")}
              aria-label={t("settings.profiles.drag")}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", key);
                setDragKey(key);
              }}
              onDragEnd={() => {
                setDragKey(null);
                setOverKey(null);
              }}
            >
              <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">
                {[2, 7, 12].flatMap((y) => [2, 8].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.2" />))}
              </svg>
            </span>
            <span className="profiles-cli-icon">{agentCliIcon(entry.cli)}</span>
            <span className="profiles-cli-text">
              <span className="profiles-cli-name">{CLI_INFO[entry.cli].label}</span>
              {account && <span className="profiles-cli-account" title={account}>{account}</span>}
            </span>
            <label className="profiles-cli-rotate" title={t("settings.profiles.rotateHint")}>
              <span>{t("settings.profiles.rotate")}</span>
              <Switch checked={entry.rotate} label={t("settings.profiles.rotate")} onChange={(on) => onRotate(entry, on)} />
            </label>
            {onLogin && (
              <button type="button" className="settings-choice" onClick={() => onLogin(entry.ref, entry.cli)}>
                {entry.logged_in ? t("settings.profiles.relogin") : t("settings.profiles.signIn")}
              </button>
            )}
            {entry.logged_in && (
              <button type="button" className="settings-choice is-danger" onClick={() => onLogout(entry)}>
                {t("settings.profiles.logout")}
              </button>
            )}
            <button
              type="button"
              className="settings-choice profiles-cli-remove"
              title={t("settings.profiles.removeAccount")}
              aria-label={t("settings.profiles.removeAccount")}
              onClick={() => onRemove(entry)}
            >
              ×
            </button>
          </div>
        );
      })}
      {entries.length > 1 && <p className="profiles-order-hint">{t("settings.profiles.orderHint")}</p>}
      {onLogin && installed.length > 0 && (
        <div className="profiles-add">
          <button
            type="button"
            className="settings-choice"
            aria-haspopup="menu"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              show(
                rect.left,
                rect.bottom + 4,
                installed.map((cli) => ({
                  label: CLI_INFO[cli].label,
                  icon: agentCliIcon(cli),
                  onSelect: () => onAdd(cli),
                })),
              );
            }}
          >
            + {t("settings.profiles.addAccount")}
          </button>
        </div>
      )}
    </div>
  );
}

/** The dialog behind the page's "New profile" button: name, colour and
 * whether to copy the default profile's settings. Closes itself on success. */
function NewProfileDialog({ onClose }: { onClose: () => void }) {
  const exitRef = useExitGhost<HTMLDivElement>();
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [color, setColor] = useState(PROFILE_COLORS[0]);
  const [copySettings, setCopySettings] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function handleCreate() {
    const trimmed = name.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setError(null);
    try {
      await createProfile(trimmed, color, copySettings);
      onClose();
    } catch (e) {
      setError(String(e));
      setCreating(false);
    }
  }

  return createPortal(
    <div
      className="modal-backdrop"
      ref={exitRef}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-panel profiles-dialog" role="dialog" aria-modal="true" aria-label={t("settings.profiles.newTitle")}>
        <div className="profiles-dialog-title">{t("settings.profiles.newTitle")}</div>
        <input
          type="text"
          className="settings-text-input"
          value={name}
          aria-label={t("settings.profiles.name")}
          placeholder={t("settings.profiles.name")}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void handleCreate();
          }}
        />
        <ColorPicker value={color} onChange={setColor} label={t("settings.profiles.color")} />
        <label className="profiles-check">
          <input type="checkbox" checked={copySettings} onChange={(e) => setCopySettings(e.target.checked)} />
          <span>
            <span className="settings-row-label">{t("settings.profiles.copySettings")}</span>
            <span className="settings-row-desc">{t("settings.profiles.copySettingsHint")}</span>
          </span>
        </label>
        {error && <span className="settings-field-hint is-error">{error}</span>}
        <div className="profiles-dialog-actions">
          <button type="button" className="settings-choice" onClick={onClose}>
            {t("settings.profiles.cancel")}
          </button>
          <button
            type="button"
            className="settings-choice is-primary"
            disabled={!name.trim() || creating}
            onClick={() => void handleCreate()}
          >
            {t("settings.profiles.create")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The Profiles settings page: the implicit default profile and one card per
 * extra profile (each lists its signed-in agents with sign-out and a "+" to
 * add others; rename/recolour, delete) and a button opening a dialog to create
 * more. `onLogin` opens the dedicated provider dialog under that profile;
 * without it the sign-in buttons are hidden. */
export function ProfilesSettings({ onLogin }: { onLogin?: (profileId: string | null, cli: AgentCli) => void }) {
  const { t } = useI18n();
  const confirm = useConfirmDialog();
  const { profiles, default_entries } = useProfiles();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState(PROFILE_COLORS[0]);
  const [cardError, setCardError] = useState<{ id: string; message: string } | null>(null);

  const [creatingOpen, setCreatingOpen] = useState(false);

  function startEdit(profile: ProfileInfo) {
    setEditingId(profile.id);
    setEditName(profile.name);
    setEditColor(profile.color);
    setCardError(null);
  }

  async function saveEdit(profile: ProfileInfo) {
    const name = editName.trim();
    if (!name) return;
    try {
      await updateProfile(profile.id, name, editColor);
      setEditingId(null);
      setCardError(null);
    } catch (e) {
      setCardError({ id: profile.id, message: String(e) });
    }
  }

  async function handleDelete(profile: ProfileInfo) {
    const ok = await confirm({
      title: t("settings.profiles.deleteConfirm.title"),
      message: t("settings.profiles.deleteConfirm.message", { name: profile.name }),
      confirmLabel: t("settings.profiles.delete"),
      danger: true,
    });
    if (!ok) return;
    const withFiles = await confirm({
      title: t("settings.profiles.deleteFiles.title"),
      message: t("settings.profiles.deleteFiles.message"),
      confirmLabel: t("settings.profiles.delete"),
      danger: true,
    });
    try {
      await deleteProfile(profile.id, withFiles);
      setCardError(null);
    } catch (e) {
      setCardError({ id: profile.id, message: String(e) });
    }
  }

  /** Runs a profile change; a failure shows on the card of `base` (null = default). */
  async function guarded(base: string | null, run: () => Promise<unknown>) {
    try {
      await run();
      setCardError(null);
    } catch (e) {
      setCardError({ id: base ?? DEFAULT_CARD, message: String(e) });
    }
  }

  async function handleLogout(base: string | null, profileName: string, entry: ProfileEntry) {
    const name = CLI_INFO[entry.cli].label;
    const ok = await confirm({
      title: t("settings.profiles.logoutConfirm.title", { name }),
      message: t("settings.profiles.logoutConfirm.message", { name, profile: profileName }),
      confirmLabel: t("settings.profiles.logout"),
      danger: true,
    });
    if (!ok) return;
    // An extra account is signed out by its ref.
    await guarded(base, () => logoutProfile(entry.ref, entry.cli));
    // The shortcuts' cached sign-in check is the default profile's main account.
    if (base === null && entry.ref === null) void defaultCliStatus(entry.cli, true);
  }

  /** An extra account is deleted for good (folder included) after a confirm; a main one is only taken off the list. */
  async function handleRemove(base: string | null, profileName: string, entry: ProfileEntry) {
    if (entry.account !== "main") {
      const ok = await confirm({
        title: t("settings.profiles.removeConfirm.title"),
        message: t("settings.profiles.removeConfirm.message", { name: CLI_INFO[entry.cli].label, account: accountText(entry.ident, t("profiles.apiKey"), false) ?? entry.account, profile: profileName }),
        confirmLabel: t("settings.profiles.remove"),
        danger: true,
      });
      if (!ok) return;
    }
    await guarded(base, () => removeProfileAccount(entry.ref, entry.cli, entry.account !== "main"));
  }

  /** Adds an account of `cli` (a first one, or another of an agent already listed), then asks to sign in to it. */
  async function handleAdd(base: string | null, cli: AgentCli) {
    try {
      const ref = await addProfileAccount(base, cli);
      setCardError(null);
      onLogin?.(ref, cli);
    } catch (e) {
      setCardError({ id: base ?? DEFAULT_CARD, message: String(e) });
    }
  }

  const toPayload = (list: ProfileEntry[]) => list.map((e) => ({ cli: e.cli, account: e.account, rotate: e.rotate }));

  /** The list and its actions for one card (`base` null = the default profile). */
  const cliProps = (base: string | null, profileName: string, entries: ProfileEntry[] | undefined) => ({
    entries: entries ?? [],
    onLogin,
    onLogout: (entry: ProfileEntry) => void handleLogout(base, profileName, entry),
    onRemove: (entry: ProfileEntry) => void handleRemove(base, profileName, entry),
    onReorder: (next: ProfileEntry[]) => void guarded(base, () => setProfileEntries(base, toPayload(next))),
    onRotate: (entry: ProfileEntry, rotate: boolean) =>
      void guarded(base, () => setProfileEntries(base, toPayload((entries ?? []).map((e) => (e === entry ? { ...e, rotate } : e))))),
    onAdd: (cli: AgentCli) => void handleAdd(base, cli),
  });

  return (
    <div id={settingDomId("profiles")}>
      <div className="profiles-toolbar">
        <p className="profiles-intro">{t("settings.profiles.intro")}</p>
        <button type="button" className="settings-choice is-primary" onClick={() => setCreatingOpen(true)}>
          + {t("settings.profiles.newTitle")}
        </button>
      </div>

      <div className="profiles-list">
        <div className="settings-card profiles-card">
          <div className="profiles-head">
            <span className="profiles-swatch is-default" />
            <div className="profiles-title">
              <div className="settings-row-label">{t("settings.profiles.default")}</div>
              <p className="settings-row-desc">{t("settings.profiles.defaultHint")}</p>
            </div>
          </div>
          <ProfileClis {...cliProps(null, t("settings.profiles.default"), default_entries)} />
          {cardError?.id === DEFAULT_CARD && <span className="settings-field-hint is-error profiles-error">{cardError.message}</span>}
        </div>

        {profiles.length === 0 && <p className="profiles-empty">{t("settings.profiles.empty")}</p>}

        {profiles.map((profile) => {
          const editing = editingId === profile.id;
          return (
            <div key={profile.id} className="settings-card profiles-card">
              <div className="profiles-head">
                <span className="profiles-swatch" style={{ background: editing ? editColor : profile.color }} />
                {editing ? (
                  <div className="profiles-edit">
                    <input
                      type="text"
                      className="settings-text-input"
                      value={editName}
                      aria-label={t("settings.profiles.name")}
                      placeholder={t("settings.profiles.name")}
                      autoFocus
                      onChange={(e) => setEditName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveEdit(profile);
                        if (e.key === "Escape") setEditingId(null);
                      }}
                    />
                    <ColorPicker value={editColor} onChange={setEditColor} label={t("settings.profiles.color")} />
                    <div className="settings-choice-row">
                      <button
                        type="button"
                        className="settings-choice is-primary"
                        disabled={!editName.trim()}
                        onClick={() => void saveEdit(profile)}
                      >
                        {t("settings.profiles.save")}
                      </button>
                      <button type="button" className="settings-choice" onClick={() => setEditingId(null)}>
                        {t("settings.profiles.cancel")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="profiles-title">
                      <div className="settings-row-label">{profile.name}</div>
                      <div className="profiles-dir" title={profile.dir}>
                        <bdi>{profile.dir}</bdi>
                      </div>
                    </div>
                    <div className="settings-choice-row">
                      <button type="button" className="settings-choice" onClick={() => startEdit(profile)}>
                        {t("settings.profiles.edit")}
                      </button>
                      <button type="button" className="settings-choice is-danger" onClick={() => void handleDelete(profile)}>
                        {t("settings.profiles.delete")}
                      </button>
                    </div>
                  </>
                )}
              </div>

              <ProfileClis {...cliProps(profile.id, profile.name, profile.entries)} />
              {cardError?.id === profile.id && (
                <span className="settings-field-hint is-error profiles-error">{cardError.message}</span>
              )}
            </div>
          );
        })}
      </div>

      {creatingOpen && <NewProfileDialog onClose={() => setCreatingOpen(false)} />}
    </div>
  );
}
