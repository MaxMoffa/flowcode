import { useEffect, useState, type ReactNode } from "react";
import { AdaptiveSheet } from "./AdaptiveSheet";
import type { SheetVariant } from "./sheetLayout";
import { useBackHandler, useEscape } from "./back";
import { t } from "./i18n";
import { AgentLogo, CloseIcon, Svg } from "./icons";
import { profileAction, useSupports, type ProfileAccounts, type ProfileCli, type ProfileEntryWire, type ProfileInfo } from "./remote";
import { identText } from "./profileRef";
import { agentName } from "./common";
import { openProviderAuth } from "./ProviderAuth";
import { useAgentUsable } from "./NewTerminalSheet";

/** Preset badge colors, same as the desktop's profile editor. */
const COLORS = ["#4f8cff", "#22c55e", "#f59e0b", "#ef4444", "#a855f7", "#14b8a6", "#ec4899", "#64748b"];
const CLIS: { id: ProfileCli; name: string }[] = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "vibe", name: "Mistral Vibe" },
  { id: "gemini", name: "Gemini CLI" },
  { id: "opencode", name: "OpenCode" },
  { id: "cline", name: "Cline" },
];

type LoggedIn = Record<ProfileCli, boolean>;

/** What the open sheet is about: the new-profile form, the agents a profile can still sign in, or a sign-out to confirm. `id` "" is the default profile. */
type SheetState =
  | { kind: "new" }
  | { kind: "add"; id: string; name: string; off: ProfileCli[] }
  /** `id` is the account's profile ref when it is an extra one, else the profile id. */
  | { kind: "logout"; id: string; name: string; cli: ProfileCli }
  | { kind: "addAccount"; id: string; name: string }
  | { kind: "remove"; id: string; name: string; entry: ProfileEntryWire };

function Colors({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="prof-colors" role="radiogroup" aria-label={t("profileColor")}>
      {COLORS.map((c) => (
        <button key={c} type="button" role="radio" aria-checked={value === c} aria-label={c} className={"prof-color" + (value === c ? " on" : "")} style={{ background: c }} onClick={() => onChange(c)} />
      ))}
    </div>
  );
}

function Check({ label, hint, on, onChange }: { label: string; hint: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="checkbox" aria-checked={on} className="prof-check" onClick={() => onChange(!on)}>
      <span className={"prof-box" + (on ? " on" : "")} aria-hidden="true">
        {on && (
          <Svg size={14} strokeWidth={3}>
            <path d="M5 12l5 5 9-10" />
          </Svg>
        )}
      </span>
      <span className="set-label">
        {label}
        <small className="set-hint">{hint}</small>
      </span>
    </button>
  );
}

/** Bottom sheet, same look as the terminal's (a dialog, or a side drawer for a picker, on the tablet layout). Always mounted so it can slide; closes on Escape, Back, the scrim or a swipe down. */
function Sheet({ open, onClose, title, subtitle, variant = "dialog", children }: { open: boolean; onClose: () => void; title: string; subtitle?: string; variant?: SheetVariant; children: ReactNode }) {
  useEscape(open, onClose);
  useBackHandler(open, onClose);

  // Under <body>, not the page: the page slides in with a transform, which would pin the fixed layer to it.
  return (
    <AdaptiveSheet open={open} onClose={onClose} family="ps" variant={variant} side="right" portal label={title}>
      <div className="ps-grabber" />
      <header className="ps-head">
        <div className="ps-titles">
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button type="button" className="ps-close" aria-label={t("closeViewer")} onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <div className="ps-body">{children}</div>
    </AdaptiveSheet>
  );
}

function NewProfileSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState("");
  const [color, setColor] = useState(COLORS[0]);
  const [copy, setCopy] = useState(true);
  const close = () => {
    onClose();
    setName("");
    setColor(COLORS[0]);
    setCopy(true);
  };
  const create = () => {
    const n = name.trim();
    if (!n) return;
    profileAction({ op: "create", name: n, color, copySettings: copy });
    close();
  };
  return (
    <Sheet open={open} onClose={close} title={t("profileNew")}>
      <input className="set-input" value={name} maxLength={64} aria-label={t("profileName")} placeholder={t("profileName")} enterKeyHint="done" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
      <Colors value={color} onChange={setColor} />
      <Check label={t("profileCopySettings")} hint={t("profileCopySettingsHint")} on={copy} onChange={setCopy} />
      <button type="button" className="btn primary big" disabled={!name.trim()} onClick={create}>
        {t("profileCreate")}
      </button>
    </Sheet>
  );
}

/** The agents signed in under a profile, each with sign-in-again / sign-out, and the way to add one. */
/** The line under an agent's name: the email it is signed in with, or the key's tail; "" when unknown. */
function accountLine(ident: ProfileAccounts[ProfileCli]): string {
  if (!ident) return "";
  if (ident.kind === "account") return ident.label ? (ident.detail ? `${ident.label} · ${ident.detail}` : ident.label) : "";
  return [t("profileApiKey"), ident.label, ident.detail].filter(Boolean).join(" · ");
}

/** The agents signed in under a profile, each with sign-in-again / sign-out, and the way to add one. */
function Agents({ id, name, loggedIn, accounts, onAdd, onLogout }: { id: string; name: string; loggedIn: LoggedIn; accounts?: ProfileAccounts; onAdd: (off: ProfileCli[]) => void; onLogout: (cli: ProfileCli) => void }) {
  // Older desktops can sign a profile in but not out, and know nothing of the default profile's agents.
  const canLogin = useSupports("profileLogin");
  const canLogout = useSupports("profileAgents");
  const agentUsable = useAgentUsable();
  if (!canLogin) return null;
  const on = CLIS.filter((c) => loggedIn[c.id] && agentUsable(c.id));
  const off = CLIS.filter((c) => !loggedIn[c.id] && agentUsable(c.id));
  return (
    <>
      {on.length === 0 && <div className="prof-cli prof-none">{t("profileNoAgents")}</div>}
      {on.map((c) => {
        const acc = accountLine(accounts?.[c.id]);
        return (
        <div key={c.id} className="prof-cli">
          <span className="prof-cli-tx">
            <b>{c.name}</b>
            {acc && <small className="prof-cli-acc">{acc}</small>}
          </span>
          <button
            type="button"
            className="btn ghost prof-small"
            onClick={() => {
              openProviderAuth(c.id, id, name);
            }}
          >
            {t("profileRelogin")}
          </button>
          {canLogout && (
            <button type="button" className="btn ghost prof-small prof-out" aria-label={`${t("profileLogout")} ${c.name} (${name})`} onClick={() => onLogout(c.id)}>
              {t("profileLogout")}
            </button>
          )}
        </div>
        );
      })}
      {off.length > 0 && (
        <div className="prof-cli">
          <button type="button" className="btn ghost prof-add" onClick={() => onAdd(off.map((c) => c.id))}>
            + {t("profileAddAgent")}
          </button>
        </div>
      )}
    </>
  );
}

/** What the card's list asks the page to do (each opens a sheet there, or sends a request). */
interface EntryActions {
  onLogout: (e: ProfileEntryWire) => void;
  onRemove: (e: ProfileEntryWire) => void;
  onAddAccount: () => void;
}

/** A profile's accounts as one flat ordered list (cap "profileAccounts"): the same agent may appear several times. The order is the rotation order. */
function Entries({ id, name, entries, actions }: { id: string; name: string; entries: ProfileEntryWire[]; actions: EntryActions }) {
  const save = (next: ProfileEntryWire[]) => profileAction({ op: "entriesSet", id, entries: next.map((e) => ({ cli: e.cli, account: e.account, rotate: e.rotate })) });
  const move = (i: number, by: -1 | 1) => {
    const next = entries.slice();
    [next[i], next[i + by]] = [next[i + by], next[i]];
    save(next);
  };
  const setRotate = (i: number, rotate: boolean) => save(entries.map((e, j) => (j === i ? { ...e, rotate } : e)));
  return (
    <>
      {entries.length === 0 && <div className="prof-cli prof-none">{t("profileNoAgents")}</div>}
      {entries.map((e, i) => {
        const acc = identText(e.ident, true);
        const label = agentName(e.cli);
        return (
          <div key={`${e.cli}:${e.account}`} className={"prof-entry" + (e.loggedIn ? "" : " off")}>
            <div className="prof-cli">
              <AgentLogo cli={e.cli} size={20} />
              <span className="prof-cli-tx">
                <b>{label}</b>
                <small className="prof-cli-acc">{e.loggedIn ? (acc ?? "") : t("profileSignedOut")}</small>
              </span>
              <button type="button" className="btn ghost prof-small" aria-label={`${e.loggedIn ? t("profileRelogin") : t("profileSignIn")} ${label} (${name})`} onClick={() => openProviderAuth(e.cli, e.ref ?? "", name)}>
                {e.loggedIn ? t("profileRelogin") : t("profileSignIn")}
              </button>
            </div>
            <div className="prof-entry-ctl">
              <button type="button" role="switch" aria-checked={e.rotate} aria-label={`${t("profileRotate")}: ${label}`} className={"switch" + (e.rotate ? " on" : "")} onClick={() => setRotate(i, !e.rotate)}>
                <i />
              </button>
              <span className="prof-entry-rot">{t("profileRotate")}</span>
              <button type="button" className="btn ghost prof-icon" aria-label={t("profileMoveUp")} disabled={i === 0} onClick={() => move(i, -1)}>
                <Svg size={18}>
                  <path d="M6 15l6-6 6 6" />
                </Svg>
              </button>
              <button type="button" className="btn ghost prof-icon" aria-label={t("profileMoveDown")} disabled={i === entries.length - 1} onClick={() => move(i, 1)}>
                <Svg size={18}>
                  <path d="M6 9l6 6 6-6" />
                </Svg>
              </button>
              {e.loggedIn && (
                <button type="button" className="btn ghost prof-small prof-out" aria-label={`${t("profileLogout")} ${label} (${name})`} onClick={() => actions.onLogout(e)}>
                  {t("profileLogout")}
                </button>
              )}
              <button type="button" className="btn ghost prof-small prof-out" aria-label={`${t("profileRemoveAccount")} ${label} (${name})`} onClick={() => actions.onRemove(e)}>
                {t("profileRemoveAccount")}
              </button>
            </div>
          </div>
        );
      })}
      <div className="prof-cli">
        <button type="button" className="btn ghost prof-add" onClick={actions.onAddAccount}>
          + {t("profileAddAccount")}
        </button>
      </div>
    </>
  );
}

function ProfileCard({ p, entryActions, onAdd, onLogout }: { p: ProfileInfo; entryActions: EntryActions | null; onAdd: (off: ProfileCli[]) => void; onLogout: (cli: ProfileCli) => void }) {
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [name, setName] = useState(p.name);
  const [color, setColor] = useState(p.color);
  const [withFiles, setWithFiles] = useState(false);

  const save = () => {
    const n = name.trim();
    if (!n) return;
    profileAction({ op: "update", id: p.id, name: n, color });
    setMode("view");
  };

  return (
    <div className="card set-card prof-card">
      <div className="prof-head">
        <i className="prof-dot" style={{ background: mode === "edit" ? color : p.color }} />
        <b className="prof-name">{p.name}</b>
        {mode === "view" && (
          <button
            type="button"
            className="btn ghost prof-small"
            onClick={() => {
              setName(p.name);
              setColor(p.color);
              setMode("edit");
            }}
          >
            {t("profileEdit")}
          </button>
        )}
      </div>

      {mode === "edit" && (
        <div className="prof-form">
          <input className="set-input" value={name} maxLength={64} aria-label={t("profileName")} placeholder={t("profileName")} enterKeyHint="done" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} />
          <Colors value={color} onChange={setColor} />
          <div className="prof-actions">
            <button type="button" className="btn primary" disabled={!name.trim()} onClick={save}>
              {t("profileSave")}
            </button>
            <button type="button" className="btn ghost" onClick={() => setMode("view")}>
              {t("profileCancel")}
            </button>
            <button
              type="button"
              className="btn ghost prof-danger"
              onClick={() => {
                setWithFiles(false);
                setMode("delete");
              }}
            >
              {t("profileDelete")}
            </button>
          </div>
        </div>
      )}

      {mode === "delete" && (
        <div className="prof-form">
          <b>{t("profileDeleteTitle", { name: p.name })}</b>
          <p className="prof-note">{t("profileDeleteHint")}</p>
          <Check label={t("profileDeleteFiles")} hint={t("profileDeleteFilesHint")} on={withFiles} onChange={setWithFiles} />
          <div className="prof-actions">
            <button type="button" className="btn prof-danger-fill" onClick={() => profileAction({ op: "delete", id: p.id, deleteFiles: withFiles })}>
              {t("profileDelete")}
            </button>
            <button type="button" className="btn ghost" onClick={() => setMode("edit")}>
              {t("profileCancel")}
            </button>
          </div>
        </div>
      )}

      {mode !== "delete" && (entryActions && p.entries ? <Entries id={p.id} name={p.name} entries={p.entries} actions={entryActions} /> : <Agents id={p.id} name={p.name} loggedIn={p.loggedIn} accounts={p.accounts} onAdd={onAdd} onLogout={onLogout} />)}
    </div>
  );
}

/** The Profili page: the desktop's account profiles, mirrored. Every change is a request to the desktop; the list updates when it answers. `defaultLoggedIn` is null for a desktop that doesn't send it. */
export function ProfilesPage({ profiles, defaultLoggedIn, defaultAccounts, defaultEntries }: { profiles: ProfileInfo[] | null; defaultLoggedIn: LoggedIn | null; defaultAccounts?: ProfileAccounts; defaultEntries?: ProfileEntryWire[] | null }) {
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [open, setOpen] = useState(false);
  const canAgents = useSupports("profileAgents");
  const canAccounts = useSupports("profileAccounts");
  const agentUsable = useAgentUsable();
  const show = (s: SheetState) => {
    setSheet(s);
    setOpen(true);
  };
  const close = () => setOpen(false);
  // An account the desktop is adding (`accountAdd`): its sign-in opens HERE once the new entry shows up in the mirrored list.
  const [adding, setAdding] = useState<{ id: string; name: string; cli: ProfileCli; before: Set<string> } | null>(null);
  const entriesFor = (id: string) => (id ? profiles?.find((p) => p.id === id)?.entries : defaultEntries) ?? [];
  useEffect(() => {
    if (!adding) return;
    const fresh = entriesFor(adding.id).find((e) => e.cli === adding.cli && !adding.before.has(e.account));
    if (!fresh) return;
    setAdding(null);
    openProviderAuth(fresh.cli, fresh.ref ?? "", adding.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adding, profiles, defaultEntries]);
  // The state outlives the closing, so the sheet's content stays put while it slides out.
  const add = sheet?.kind === "add" ? sheet : null;
  const out = sheet?.kind === "logout" ? sheet : null;
  const outName = CLIS.find((c) => c.id === out?.cli)?.name ?? "";
  const addAcc = sheet?.kind === "addAccount" ? sheet : null;
  const rem = sheet?.kind === "remove" ? sheet : null;
  const remExtra = !!rem?.entry.ref && rem.entry.account !== "main";
  const remName = rem ? [agentName(rem.entry.cli), identText(rem.entry.ident)].filter(Boolean).join(" · ") : "";
  /** The list actions of a profile (`id` "" = the default one), when the desktop sends account lists. */
  const actionsFor = (id: string, name: string): EntryActions | null =>
    canAccounts
      ? {
          // An extra account signs out by its ref, a main one by its profile.
          onLogout: (e) => show({ kind: "logout", id: e.ref ?? "", name, cli: e.cli }),
          onRemove: (e) => show({ kind: "remove", id, name, entry: e }),
          onAddAccount: () => show({ kind: "addAccount", id, name }),
        }
      : null;

  if (profiles === null) return <div className="empty">{t("profilesWaiting")}</div>;
  const defaultName = t("defaultProfile");
  return (
    <>
      <button type="button" className="btn primary big prof-new" onClick={() => show({ kind: "new" })}>
        + {t("profileNew")}
      </button>

      <div className="card set-card prof-card">
        <div className="prof-head">
          <i className="prof-dot default" />
          {defaultLoggedIn ? (
            <b className="prof-name">{defaultName}</b>
          ) : (
            <span className="set-label">
              <b>{defaultName}</b>
              <small className="set-hint">{t("profileDefaultHint")}</small>
            </span>
          )}
        </div>
        {defaultLoggedIn && canAccounts && defaultEntries ? (
          <Entries id="" name={defaultName} entries={defaultEntries} actions={actionsFor("", defaultName)!} />
        ) : (
          defaultLoggedIn && canAgents && (
          <Agents
            id=""
            name={defaultName}
            loggedIn={defaultLoggedIn}
            accounts={defaultAccounts}
            onAdd={(off) => show({ kind: "add", id: "", name: defaultName, off })}
            onLogout={(cli) => show({ kind: "logout", id: "", name: defaultName, cli })}
          />
          )
        )}
      </div>
      {profiles.map((p) => (
        <ProfileCard key={p.id} p={p} entryActions={actionsFor(p.id, p.name)} onAdd={(off) => show({ kind: "add", id: p.id, name: p.name, off })} onLogout={(cli) => show({ kind: "logout", id: p.id, name: p.name, cli })} />
      ))}

      <NewProfileSheet open={open && sheet?.kind === "new"} onClose={close} />
      <Sheet open={open && sheet?.kind === "add"} onClose={close} variant="drawer" title={t("profileAddAgent")} subtitle={add?.name}>
        {CLIS.filter((c) => add?.off.includes(c.id) && agentUsable(c.id)).map((c) => (
          <button
            key={c.id}
            type="button"
            className="ps-row"
            onClick={() => {
              if (add) openProviderAuth(c.id, add.id, add.name);
              close();
            }}
          >
            {c.name}
          </button>
        ))}
      </Sheet>
      <Sheet open={open && sheet?.kind === "addAccount"} onClose={close} variant="drawer" title={t("profileAddAccount")} subtitle={addAcc?.name}>
        {CLIS.filter((c) => agentUsable(c.id)).map((c) => (
          <button
            key={c.id}
            type="button"
            className="ps-row"
            onClick={() => {
              // The desktop only adds the account; the effect above opens its sign-in here when the list updates.
              if (addAcc) {
                setAdding({ id: addAcc.id, name: addAcc.name, cli: c.id, before: new Set(entriesFor(addAcc.id).filter((e) => e.cli === c.id).map((e) => e.account)) });
                profileAction({ op: "accountAdd", id: addAcc.id, cli: c.id });
              }
              close();
            }}
          >
            {c.name}
          </button>
        ))}
      </Sheet>
      <Sheet open={open && sheet?.kind === "remove"} onClose={close} title={t("profileRemoveTitle", { name: remName })}>
        <p className="prof-note">{t(remExtra ? "profileRemoveExtraHint" : "profileRemoveMainHint", { name: remName, profile: rem?.name ?? "" })}</p>
        <button
          type="button"
          className="btn big prof-danger-fill"
          onClick={() => {
            if (rem) profileAction({ op: "accountRemove", ref: rem.entry.ref ?? "", cli: rem.entry.cli });
            close();
          }}
        >
          {t("profileRemoveAccount")}
        </button>
        <button type="button" className="btn ghost big" onClick={close}>
          {t("profileCancel")}
        </button>
      </Sheet>
      <Sheet open={open && sheet?.kind === "logout"} onClose={close} title={t("profileLogoutTitle", { name: outName })}>
        <p className="prof-note">{t("profileLogoutHint", { name: outName, profile: out?.name ?? "" })}</p>
        <button
          type="button"
          className="btn big prof-danger-fill"
          onClick={() => {
            if (out) profileAction({ op: "logout", id: out.id, cli: out.cli });
            close();
          }}
        >
          {t("profileLogout")}
        </button>
        <button type="button" className="btn ghost big" onClick={close}>
          {t("profileCancel")}
        </button>
      </Sheet>
    </>
  );
}
