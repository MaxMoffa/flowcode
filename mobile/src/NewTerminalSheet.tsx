import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { FolderPicker } from "./FolderPicker";
import { launchPath } from "./explorerPaths";
import { useBackHandler, useEscape } from "./back";
import { shortCwd } from "./common";
import { t } from "./i18n";
import { AgentLogo, CheckIcon, ChevronIcon, FolderIcon, TerminalIcon } from "./icons";
import { send, useRemoteSelector, useSupports, type ProfileCli, type ProfileEntryWire, type ProfileInfo } from "./remote";
import { baseOf, entriesFor, identText, parseRef } from "./profileRef";
import { safeStorage } from "./store";
import { useUiZoom } from "./uiScale";
import { useWide } from "./wide";

type Cli = ProfileCli;
export const AGENTS: { id: Cli; name: string }[] = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "vibe", name: "Mistral Vibe" },
  { id: "gemini", name: "Gemini CLI" },
  { id: "opencode", name: "OpenCode" },
  { id: "cline", name: "Cline" },
];

/** Agents the desktop only offers when it advertises the capability of the same name. */
const CAP_GATED: string[] = ["gemini", "opencode", "cline"];
/** Whether an agent can be used on a desktop with these capabilities (everything counts while they are not known yet). */
export const agentUsableOnHost = (id: string, caps: readonly string[] | undefined): boolean => !CAP_GATED.includes(id) || !caps || caps.includes(id);
/** `agentUsableOnHost` bound to the connected desktop, reactive. */
export function useAgentUsable(): (id: string) => boolean {
  const caps = useRemoteSelector((r) => r.host?.caps);
  return (id) => agentUsableOnHost(id, caps);
}

/** A terminal the user created before: what the "Recenti" chips replay with one tap. */
interface Recent {
  cwd: string | null;
  cli: Cli | null;
  profile: string | null;
}

const MAX_RECENTS = 4;
/** Whether agents open as a chat instead of a terminal; one choice for every desktop. */
const AS_CHAT_KEY = "nts.asChat";
export const recentsKey = (host: string | undefined) => "nts.recent." + (host ?? "");
const sameRecent = (a: Recent, b: Recent) => a.cwd === b.cwd && a.cli === b.cli && a.profile === b.profile;

/** The saved recents of one desktop; anything unreadable counts as none. */
export function loadRecents(key: string): Recent[] {
  try {
    const raw: unknown = JSON.parse(safeStorage.get(key) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const out: Recent[] = [];
    for (const r of raw) {
      if (typeof r !== "object" || r === null) continue;
      const { cwd, cli, profile } = r as Record<string, unknown>;
      if ((cwd !== null && typeof cwd !== "string") || (profile !== null && typeof profile !== "string")) continue;
      if (cli !== null && !AGENTS.some((a) => a.id === cli)) continue;
      out.push({ cwd, cli: cli as Cli | null, profile });
    }
    return out.slice(0, MAX_RECENTS);
  } catch {
    return [];
  }
}

/** Whether `cli` is signed in under `profile`. Automatic (null) or unknown profiles can't be judged by the phone (the desktop picks), so every agent counts. */
function agentAvailable(cli: Cli, profile: string | null, profiles: ProfileInfo[] | null, defaultLoggedIn: Record<ProfileCli, boolean> | null, defaultEntries: ProfileEntryWire[] | null = null): boolean {
  if (profile === null || !profiles) return true;
  // An account ref (`<base>@<cli>.aN`): that account must be in the list and signed in.
  const parsed = parseRef(profile);
  if (parsed.cli) return parsed.cli === cli && entriesFor(profiles, defaultEntries, parsed.base).some((e) => e.cli === cli && e.account === parsed.account && e.loggedIn);
  if (profile === "") return defaultLoggedIn ? defaultLoggedIn[cli] : true;
  return profiles.find((p) => p.id === profile)?.loggedIn[cli] === true;
}

interface NtsOption<V> {
  value: V;
  label: string;
  /** A small muted line under the label (an account). */
  sub?: string;
  icon: ReactNode;
  mono?: boolean;
}

/** One "select row" (icon, value, chevron) and the context menu it opens under (or above) itself. The menu is portalled to <body>: the sheet's backdrop-filter would otherwise trap `position: fixed` inside it. */
function NtsMenu<V extends string | null>({ label, icon, valueLabel, mono, options, value, hint, zoom, open, onToggle, onSelect, autoFocus }: { autoFocus?: boolean; label: string; icon: ReactNode; valueLabel: string; mono?: boolean; options: NtsOption<V>[]; value: V; hint?: string; zoom: number; open: boolean; onToggle: (open: boolean) => void; onSelect: (v: V) => void }) {
  const row = useRef<HTMLButtonElement>(null);
  /** Where the menu sits, measured when it opens. Rects are in screen px while the menu's own lengths are multiplied by `zoom` (it lives under <body>, outside the zoomed sheet), so they are divided by it. */
  const [pos, setPos] = useState<{ zoom: number; left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null);

  useEffect(() => {
    const el = row.current;
    if (!open || !el) return;
    const r = el.getBoundingClientRect();
    const below = innerHeight - r.bottom - 12;
    const above = r.top - 12;
    // Below by default; above only when it is cramped there and roomier up top.
    const flip = below < 220 && above > below;
    const room = flip ? above : below;
    setPos({
      zoom,
      left: r.left / zoom,
      width: r.width / zoom,
      maxHeight: Math.max(120, Math.min(innerHeight * 0.5, room)) / zoom,
      ...(flip ? { bottom: (innerHeight - r.top + 4) / zoom } : { top: (r.bottom + 4) / zoom }),
    });
  }, [open, zoom]);

  return (
    <div className="nts-field">
      <span className="nts-label">{label}</span>
      <button ref={row} type="button" data-autofocus={autoFocus || undefined} className={"nts-sel" + (open ? " open" : "")} aria-haspopup="menu" aria-expanded={open} onClick={() => onToggle(!open)}>
        {icon}
        <span className={"nts-sel-value" + (mono ? " mono" : "")}>{valueLabel}</span>
        <span className="nts-sel-chev" aria-hidden="true">
          <ChevronIcon />
        </span>
      </button>
      {open &&
        pos &&
        createPortal(
          <>
            <div className="nts-menu-scrim" onClick={() => onToggle(false)} />
            <div className="nts-menu" role="menu" aria-label={label} style={pos}>
              {options.map((o) => (
                <button key={o.value ?? "\0"} type="button" role="menuitemradio" aria-checked={o.value === value} className={o.value === value ? "on" : ""} onClick={() => onSelect(o.value)}>
                  {o.icon}
                  {o.sub ? (
                    <span className="nts-opt-label">
                      {o.label}
                      <small className="nts-opt-sub">{o.sub}</small>
                    </span>
                  ) : (
                    <span className={"nts-opt-label" + (o.mono ? " mono" : "")}>{o.label}</span>
                  )}
                  {o.value === value && <CheckIcon />}
                </button>
              ))}
              {hint && <p className="nts-menu-hint">{hint}</p>}
            </div>
          </>,
          document.body,
        )}
    </div>
  );
}

const Dot = ({ color }: { color: string }) => <i className="dot" style={{ background: color }} />;
const agentIcon = (cli: Cli | null) => (cli ? <AgentLogo cli={cli} size={18} /> : <TerminalIcon />);
const agentName = (cli: Cli | null) => AGENTS.find((a) => a.id === cli)?.name ?? t("newTermShell");

/** "Nuovo terminale": where (a folder of the open tabs, or the desktop's start
 * folder), under which account profile and what to run (a shell, or an agent
 * straight away). The desktop opens it as a new tab; `onCreate` runs once the
 * request is sent. A bottom sheet on the phone, a centered dialog on the
 * tablet layout (Enter opens, on a hardware keyboard). */
export function NewTerminalSheet({ open, folders, onClose, onCreate, initialCwd = null, initialCli = null, agentOnly = false }: { open: boolean; folders: string[]; onClose: () => void; onCreate: (asChat: boolean, label: string, firstPrompt?: string, expect?: { agent: string; cwd?: string }) => void; initialCwd?: string | null; initialCli?: Cli | null; agentOnly?: boolean }) {
  /** null = the desktop's start folder. */
  const [cwd, setCwd] = useState<string | null>(initialCwd);
  const [cli, setCli] = useState<Cli | null>(initialCli);
  /** Which account of `cli` when the chosen profile lists several (cap "profileAccounts"). */
  const [account, setAccount] = useState("main");
  /** null = automatic (the folder's project default), "" = the default profile. */
  const [profile, setProfile] = useState<string | null>(null);
  /** The select row whose menu is open. */
  const [menu, setMenu] = useState<"cwd" | "profile" | "agent" | null>(null);
  const canPickProfile = useSupports("newTabProfile");
  const agentUsable = useAgentUsable();
  const canChat = useSupports("chat");
  const [asChat, setAsChat] = useState(() => safeStorage.get(AS_CHAT_KEY) === "1");
  const profiles = useRemoteSelector((r) => r.profiles);
  const defaultLoggedIn = useRemoteSelector((r) => r.defaultLoggedIn);
  const defaultEntries = useRemoteSelector((r) => r.defaultEntries);
  const canAccounts = useSupports("profileAccounts");
  const hostName = useRemoteSelector((r) => r.hostName);
  const key = recentsKey(hostName);
  const [saved, setSaved] = useState(() => ({ key, list: loadRecents(key) }));
  if (saved.key !== key) setSaved({ key, list: loadRecents(key) });
  const wide = useWide();
  const uiZoom = useUiZoom();
  /** Only the wide dialog is scaled; the phone sheet keeps its size. */
  const zoom = wide ? uiZoom : 1;
  const closeMenu = () => setMenu(null);
  // The menu registers last, so Back and Escape close just it before the sheet.
  useBackHandler(open && menu !== "cwd", onClose);
  useBackHandler(menu !== null && menu !== "cwd", closeMenu);
  useEscape(open && menu === null, onClose);
  useEscape(menu !== null && menu !== "cwd", closeMenu);

  const showProfiles = canPickProfile && !!profiles && profiles.length > 0;
  /** The signed-in accounts of a chosen profile, in the profile's order; empty for automatic or an older desktop (the agent list shows then). */
  const accountsOf = (p: string | null): ProfileEntryWire[] => {
    if (!canAccounts || !canPickProfile) return [];
    // With no profile besides the default (no selector shown) "automatic" is the default profile: its extra accounts are offered when it has some.
    const signed = (defaultEntries ?? []).filter((e) => e.loggedIn);
    const own = p === null && profiles?.length === 0 && signed.some((e) => e.account !== "main" || signed.filter((o) => o.cli === e.cli).length > 1);
    const target = p ?? (own ? "" : null);
    return target === null ? [] : entriesFor(profiles, defaultEntries, baseOf(target)).filter((e) => e.loggedIn && agentUsable(e.cli));
  };
  const usable = (c: Cli, p: string | null) => {
    const list = accountsOf(p);
    // A ref that names an account is judged on that account; a plain profile on its list when it has one.
    return agentUsable(c) && (list.length > 0 && !parseRef(p).cli ? list.some((e) => e.cli === c) : agentAvailable(c, p, canPickProfile ? profiles : null, defaultLoggedIn, defaultEntries));
  };
  const accounts = accountsOf(profile);
  /** The account picked for `cli`: the chosen one, else the profile's first of that agent. */
  const picked = cli ? (accounts.find((e) => e.cli === cli && e.account === account) ?? accounts.find((e) => e.cli === cli)) : undefined;
  /** What the request carries as profile: an account's ref ("" = the default profile's main one), else the profile as chosen. */
  const profileValue = picked ? (picked.ref ?? "") : profile;

  const create = (v: Recent = { cwd, cli, profile: profileValue }) => {
    const p = canPickProfile ? v.profile : null;
    const entry: Recent = { cwd: v.cwd, cli: v.cli, profile: p };
    const list = [entry, ...saved.list.filter((r) => !sameRecent(r, entry))].slice(0, MAX_RECENTS);
    safeStorage.set(key, JSON.stringify(list));
    setSaved({ key, list });
    const chat = canChat && asChat && v.cli !== null;
    if (chat) send({ t: "newchat", cli: v.cli!, ...(v.cwd ? { cwd: launchPath(v.cwd) } : {}), ...(p !== null ? { profile: p } : {}) });
    else send({ t: "newtab", ...(v.cwd ? { cwd: launchPath(v.cwd) } : {}), ...(v.cli ? { cli: v.cli } : {}), ...(p !== null ? { profile: p } : {}) });
    onCreate(chat, v.cwd ? `${agentName(v.cli)} · ${shortCwd(v.cwd)}` : agentName(v.cli), undefined, v.cli ? { agent: v.cli, ...(v.cwd ? { cwd: launchPath(v.cwd) } : {}) } : undefined);
    onClose();
  };

  // Enter opens, on a hardware keyboard (wide layout); on a focused row or chip it keeps doing what that button does.
  const enter = useRef<() => void>(create);
  enter.current = create;
  useEffect(() => {
    if (!open || !wide || menu !== null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || (e.target as Element | null)?.closest?.("button")) return;
      e.preventDefault();
      enter.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, wide, menu]);

  if (!open) return null;
  if (menu === "cwd") return <FolderPicker value={cwd} suggestions={[...folders, ...saved.list.flatMap((r) => r.cwd ? [r.cwd] : [])]} allowDefault onClose={closeMenu} onPick={(path) => { setCwd(path); setMenu(null); }} />;

  /** Picking a profile drops an agent that isn't signed in under it. */
  const pickProfile = (p: string | null) => {
    setProfile(p);
    if (!cli) return;
    if (!usable(cli, p)) setCli(null);
    else setAccount(accountsOf(p).find((e) => e.cli === cli)?.account ?? "main");
  };
  const profileInfo = (id: string) => profiles?.find((p) => p.id === baseOf(id));
  const profileName = (p: string) => (baseOf(p) === "" ? t("defaultProfile") : (profileInfo(p)?.name ?? p));
  const profileColor = (p: string) => (baseOf(p) === "" ? "var(--muted)" : (profileInfo(p)?.color ?? "var(--muted)"));

  const recents = saved.list.filter((r) => (r.cli === null || usable(r.cli, r.profile)) && (r.profile === null || (canPickProfile && (baseOf(r.profile) === "" || !!profileInfo(r.profile)))));
  const agents = AGENTS.filter((a) => usable(a.id, profile));
  const toggle = (m: NonNullable<typeof menu>) => (o: boolean) => setMenu(o ? m : null);
  const toggleChat = () => {
    safeStorage.set(AS_CHAT_KEY, asChat ? "0" : "1");
    setAsChat(!asChat);
  };
  const choose =
    <V,>(set: (v: V) => void) =>
    (v: V) => {
      set(v);
      setMenu(null);
    };

  return (
    <AdaptiveSheet open portal family="nts" variant="dialog" onClose={onClose} label={agentOnly ? t("filesAgent") : t("newTerminal")}>
      <div className="nts-grab" aria-hidden="true" />
      <h2>{agentOnly ? t("filesAgent") : t("newTerminal")}</h2>
      <div className="nts-body">
        {!agentOnly && !initialCwd && recents.length > 0 && (
          <div className="nts-field">
            <span className="nts-label">
              {t("newTermRecent")}
              <small>{t("newTermRecentHint")}</small>
            </span>
            <div className="nts-recents">
              {recents.map((r) => (
                <button key={`${r.cwd}|${r.cli}|${r.profile}`} type="button" className="nts-chip" aria-label={`${agentName(r.cli)} · ${r.cwd ? shortCwd(r.cwd) : t("newTermStartFolder")}`} onClick={() => create(r)}>
                  <span className="nts-chip-head">{agentIcon(r.cli)}<span className="nts-chip-text">{agentName(r.cli)}</span>{r.profile !== null && <Dot color={profileColor(r.profile)} />}</span>
                  <span className="nts-chip-cwd">{r.cwd ? shortCwd(r.cwd) : t("newTermStartFolder")}</span>
                </button>
              ))}
            </div>
            <div className="nts-or" aria-hidden="true">
              <span>{t("newTermOrCustom")}</span>
            </div>
          </div>
        )}
        <div className="nts-field"><span className="nts-label">{t("newTermFolder")}</span><button type="button" data-autofocus className="nts-sel" aria-haspopup="dialog" onClick={() => setMenu("cwd")}><FolderIcon /><span className="nts-sel-value mono">{cwd ? shortCwd(cwd) : t("newTermStartFolder")}</span><ChevronIcon /></button></div>
        {showProfiles && (
          <NtsMenu
            label={t("newTermProfile")}
            icon={profile === null ? <i className="dot" /> : <Dot color={profileColor(profile)} />}
            valueLabel={profile === null ? t("newTermProfileAuto") : profileName(profile)}
            value={profile}
            options={[
              { value: null, label: t("newTermProfileAuto"), icon: <i className="dot" /> },
              { value: "", label: t("defaultProfile"), icon: <Dot color="var(--muted)" /> },
              ...profiles.map((p) => ({ value: p.id as string | null, label: p.name, icon: <Dot color={p.color} /> })),
            ]}
            zoom={zoom}
            open={menu === "profile"}
            onToggle={toggle("profile")}
            onSelect={choose(pickProfile)}
          />
        )}
        <NtsMenu
          label={t("newTermAgent")}
          icon={agentIcon(cli)}
          valueLabel={[agentName(cli), picked && accounts.filter((e) => e.cli === cli).length > 1 ? identText(picked.ident) : null].filter(Boolean).join(" · ")}
          value={cli === null ? null : picked ? `${picked.cli}:${picked.account}` : cli}
          options={[
            ...(!agentOnly ? [{ value: null as string | null, label: t("newTermShell"), icon: <TerminalIcon /> }] : []),
            // A profile with an account list offers its accounts, in its order; otherwise the agents.
            ...(accounts.length > 0
              ? accounts.map((e) => ({ value: `${e.cli}:${e.account}` as string | null, label: agentName(e.cli), sub: identText(e.ident) ?? undefined, icon: <AgentLogo cli={e.cli} size={18} /> }))
              : agents.map((a) => ({ value: a.id as string | null, label: a.name, icon: <AgentLogo cli={a.id} size={18} /> }))),
          ]}
          zoom={zoom}
          hint={agents.length === 0 && profile !== null ? t("newTermNoAgent", { profile: profileName(profile) }) : undefined}
          open={menu === "agent"}
          onToggle={toggle("agent")}
          onSelect={choose((v: string | null) => {
            const [c, a] = (v ?? "").split(":");
            setCli(v === null ? null : (c as Cli));
            setAccount(a || "main");
          })}
        />
        {canChat && cli && (
          // The whole row toggles; the switch inside is the focusable control and its click bubbles up here once.
          <div className="nts-toggle" onClick={toggleChat}>
            <span className="nts-toggle-text">
              {t("newChatToggle")}
              <small>{t("newChatHint")}</small>
            </span>
            <button type="button" role="switch" aria-checked={asChat} aria-label={t("newChatToggle")} className={"switch" + (asChat ? " on" : "")}>
              <i />
            </button>
          </div>
        )}
      </div>
      <button type="button" className="btn primary big nts-go" disabled={agentOnly && !cli} onClick={() => create()}>
        {cli ? t("newTermOpenWith", { name: agentName(cli) }) : t("newTermOpenShell")}
      </button>
    </AdaptiveSheet>
  );
}
