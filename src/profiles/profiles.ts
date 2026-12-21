import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AgentCli } from "../../shared/agentRegistry";

/** Whether each CLI is signed in under a profile - read off its files, see
 * `login_state` in src-tauri/src/profiles.rs. */
export interface LoginState {
  claude: boolean;
  codex: boolean;
  vibe: boolean;
  gemini: boolean;
  opencode: boolean;
  cline: boolean;
}

/** Who a CLI is signed in as - read off its files, see `AccountIdent` in src-tauri/src/profiles.rs. */
export interface AccountIdent {
  kind: "account" | "apiKey";
  label: string | null;
  detail: string | null;
}
export type Accounts = Partial<Record<AgentCli, AccountIdent | null>>;

/** One account of an agent in a profile's ordered list (see `EntryInfo` in profiles.rs).
 * `ref` is the profile ref to launch it with: null = the default profile's main
 * account, a base id for a main account, `<base>@<cli>.aN` for an extra one. */
export interface ProfileEntry {
  cli: AgentCli;
  account: string;
  ref: string | null;
  rotate: boolean;
  logged_in: boolean;
  ident: AccountIdent | null;
}

/** An account profile: its own CLAUDE_CONFIG_DIR / CODEX_HOME / VIBE_HOME / GEMINI_CLI_HOME / OPENCODE_CONFIG_DIR
 * under `dir`. The default profile (the CLIs' usual folders) is never in this
 * list - everywhere it's an absent / `null` / `undefined` profile id. */
export interface ProfileInfo {
  id: string;
  name: string;
  color: string;
  dir: string;
  logged_in: LoginState;
  accounts?: Accounts;
  entries?: ProfileEntry[];
}

export interface ProfilesState {
  profiles: ProfileInfo[];
  /** Normalized project folder -> profile id. */
  project_defaults: Record<string, string>;
  /** The default profile's login state (null when its folders can't be found). */
  default_logged_in: LoginState | null;
  /** The default profile's accounts (null when its folders can't be found). */
  default_accounts?: Accounts | null;
  default_entries?: ProfileEntry[];
}

const EMPTY: ProfilesState = { profiles: [], project_defaults: {}, default_logged_in: null, default_accounts: null };

let state: ProfilesState = EMPTY;
let loaded = false;
let inFlight: Promise<void> | null = null;
/** A refresh was asked for while one was running: that one may predate the
 * change that prompted this call, so one more read follows it. */
let queued = false;
const listeners = new Set<() => void>();

/** Re-reads the profiles from the backend and tells every subscriber. The
 * returned promise settles after a read that started no earlier than this
 * call, so a caller that just changed something sees it. */
export function refreshProfiles(): Promise<void> {
  if (inFlight) {
    queued = true;
    return inFlight;
  }
  const run = (): Promise<void> =>
    invoke<ProfilesState>("profiles_list")
      .then((next) => {
        state = next;
        loaded = true;
        listeners.forEach((listener) => listener());
      })
      // A failed read still counts as loaded (with what was known), or a
      // stored profile choice would hold its usage back forever.
      .catch(() => {
        loaded = true;
        listeners.forEach((listener) => listener());
      })
      .then(() => {
        if (!queued) return;
        queued = false;
        return run();
      });
  inFlight = run().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Non-hook access for code outside React (the remote publisher). */
export function getProfilesState(): ProfilesState {
  return state;
}

export function onProfilesChanged(listener: () => void): () => void {
  return subscribe(listener);
}

/** Loads the profiles once if nobody has yet. */
export function ensureProfilesLoaded(): void {
  if (!loaded) void refreshProfiles();
}

/** The profiles, shared by every component that shows them (settings page,
 * "+" menu, tab badges, usage popover): one cache, loaded on first use and
 * re-read after every change made through the helpers below. */
export function useProfiles(): ProfilesState {
  const snapshot = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (!loaded) void refreshProfiles();
  }, []);
  return snapshot;
}

/** Whether the profiles have been read from the backend at least once - until
 * then a stored profile id can't be told apart from a deleted one. */
export function useProfilesLoaded(): boolean {
  useSyncExternalStore(subscribe, () => state);
  return loaded;
}

/** One line for an account: the email (plus organization/plan with `withDetail`), or "API key · …a1B2". Null when there's nothing to show. */
export function accountText(a: AccountIdent | null | undefined, apiKeyLabel: string, withDetail: boolean): string | null {
  if (!a) return null;
  if (a.kind === "account") {
    if (!a.label) return null;
    return withDetail && a.detail ? `${a.label} · ${a.detail}` : a.label;
  }
  return [apiKeyLabel, a.label, withDetail ? a.detail : null].filter(Boolean).join(" · ");
}

/** The account a CLI is signed in with under a profile (`null`/`undefined`: the default one). */
export function useAccount(profile: string | null | undefined, cli: AgentCli | undefined): AccountIdent | null {
  const { profiles, default_accounts, default_entries } = useProfiles();
  if (!cli) return null;
  const { base, cli: refCli } = parseProfileRef(profile);
  // An extra account's ref names its own entry, not the profile's main account.
  if (refCli === cli) return entryForRef({ profiles, default_entries }, profile, cli)?.ident ?? null;
  const accounts = base ? profiles.find((p) => p.id === base)?.accounts : default_accounts;
  return accounts?.[cli] ?? null;
}

/** The profile behind `id` (a profile ref is fine: its base id is used), if it still exists. */
export function profileById(profiles: ProfilesState, id: string | null | undefined): ProfileInfo | undefined {
  const base = baseProfileId(id);
  return base ? profiles.profiles.find((p) => p.id === base) : undefined;
}

export async function createProfile(name: string, color: string, copySettings: boolean): Promise<string> {
  const created = await invoke<{ id: string }>("profile_create", { name, color, copySettings });
  await refreshProfiles();
  return created.id;
}

export async function updateProfile(id: string, name: string, color: string): Promise<void> {
  await invoke("profile_update", { id, name, color });
  await refreshProfiles();
}

export async function deleteProfile(id: string, deleteFiles: boolean): Promise<void> {
  await invoke("profile_delete", { id, deleteFiles });
  await refreshProfiles();
}

/** Signs `cli` out of profile `id` (null = the default profile). */
export async function logoutProfile(id: string | null, cli: keyof LoginState): Promise<void> {
  try {
    await invoke("profile_logout", { id, cli });
  } finally {
    await refreshProfiles();
  }
}

/** The profile a project folder (or a parent of it) is set to use, if any. */
export function profileForPath(path: string): Promise<string | null> {
  return invoke<string | null>("profile_for_path", { path }).catch(() => null);
}

const REF_CLIS: readonly string[] = ["claude", "codex", "vibe", "gemini", "opencode", "cline"];

/** Splits a profile ref like Rust `parse_ref`: `<base>` or `<base>@<cli>.aN` (empty base = default profile). */
export function parseProfileRef(ref?: string | null): { base: string | undefined; cli?: AgentCli; account?: string } {
  if (!ref) return { base: undefined };
  const at = ref.lastIndexOf("@");
  if (at >= 0) {
    const suffix = ref.slice(at + 1);
    const dot = suffix.indexOf(".");
    if (dot >= 0) {
      const cli = suffix.slice(0, dot);
      const account = suffix.slice(dot + 1);
      if (REF_CLIS.includes(cli) && /^a\d{1,3}$/.test(account)) {
        return { base: ref.slice(0, at) || undefined, cli: cli as AgentCli, account };
      }
    }
  }
  return { base: ref };
}

/** The profile id behind a ref (undefined = the default profile): what to look a profile record up by. */
export function baseProfileId(ref?: string | null): string | undefined {
  return parseProfileRef(ref).base;
}

/** The ordered entries of a profile (`undefined`/`null` = default); empty before the backend sent any. */
export function entriesOf(state: Pick<ProfilesState, "profiles" | "default_entries">, profileId: string | null | undefined): ProfileEntry[] {
  const list = profileId ? state.profiles.find((p) => p.id === profileId)?.entries : state.default_entries;
  return list ?? [];
}

/** The entry a ref launches for `cli` (a main account's ref is the base id, so `cli` tells the entries apart). */
export function entryForRef(state: Pick<ProfilesState, "profiles" | "default_entries">, ref: string | null | undefined, cli: AgentCli): ProfileEntry | undefined {
  const parsed = parseProfileRef(ref);
  const account = parsed.cli === cli ? parsed.account : "main";
  if (parsed.cli && parsed.cli !== cli) return undefined;
  return entriesOf(state, parsed.base).find((e) => e.cli === cli && e.account === account);
}

/** Whether a profile ref from outside (a phone, another PC) names something that exists: its base profile, and for an
 * account ref that account's entry. `""`/null = the default profile. */
export function profileRefExists(state: ProfilesState, ref: string | null | undefined): boolean {
  const parsed = parseProfileRef(ref);
  if (parsed.base && !state.profiles.some((p) => p.id === parsed.base)) return false;
  if (!parsed.cli) return true;
  return entriesOf(state, parsed.base).some((e) => e.cli === parsed.cli && e.account === parsed.account);
}

/** Adds an extra account of `cli` to profile `profile` (null = default). Returns the new account's profile ref. */
export async function addProfileAccount(profile: string | null, cli: AgentCli): Promise<string | null> {
  try {
    return await invoke<string | null>("profile_account_add", { profile, cli });
  } finally {
    await refreshProfiles();
  }
}

/** Removes an account: the main one is only hidden from the list, an extra one is dropped (`deleteFiles` also erases its folder). */
export async function removeProfileAccount(ref: string | null, cli: AgentCli, deleteFiles: boolean): Promise<void> {
  try {
    await invoke("profile_account_remove", { profileRef: ref ?? "", cli, deleteFiles });
  } finally {
    await refreshProfiles();
  }
}

/** Saves the profile's entry order and rotation flags. */
export async function setProfileEntries(
  profile: string | null,
  entries: { cli: AgentCli; account: string; rotate: boolean }[],
): Promise<void> {
  try {
    await invoke("profile_entries_set", { profile, entries });
  } finally {
    await refreshProfiles();
  }
}
