// The browser's end of the Docker host's account API (`/auth/*`, same origin, cookie session). Plain `fetch`:
// nothing here goes through the WebSocket, so it works before the app boots and after the socket is gone.
import { servicePath } from "../baseUrl";

export type Role = "admin" | "user";

export interface AuthUser {
  name: string;
  display: string;
  role: Role;
  defaultAgent: string | null;
  mustChangePassword: boolean;
  /** The user's home on the host (`/home/<name>`); projects live in `<home>/progetti`. */
  home: string;
}

export interface HostBrief {
  name: string;
  shortId: string;
  version: string;
}

export type MeResult =
  | { kind: "user"; user: AuthUser; host: HostBrief }
  | { kind: "anon"; setup: boolean; host: HostBrief }
  | { kind: "unreachable" };

export interface UserRow {
  name: string;
  display: string;
  role: Role;
  disabled: boolean;
  lastLoginAt: number | null;
  createdAt: number;
  homeBytes: number | null;
  online: boolean;
}

export interface SessionRow {
  id: string;
  user: string;
  ua: string;
  ip: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}

export interface PairTicket {
  ticket: string;
  code: string;
  expiresAt: number;
}

/** A refusal the server worded with `{error}`; `retryAfterSecs` comes with "rate". */
export class AuthError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryAfterSecs?: number,
  ) {
    super(code);
  }
}

const FALLBACK_HOST: HostBrief = { name: "Flowcode", shortId: "", version: "" };

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(servicePath(`auth/${path}`), {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function refusal(res: Response): Promise<AuthError> {
  let data: { error?: string; retryAfterSecs?: number } = {};
  try {
    data = (await res.json()) as typeof data;
  } catch {
    // not JSON
  }
  return new AuthError(data.error ?? `http-${res.status}`, res.status, data.retryAfterSecs);
}

async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await call(method, path, body);
  if (!res.ok) throw await refusal(res);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** Who is asking: the session's user, or why nobody. A network failure is `unreachable`, not "logged out". */
export async function fetchMe(): Promise<MeResult> {
  let res: Response;
  try {
    res = await call("GET", "me");
  } catch {
    return { kind: "unreachable" };
  }
  try {
    if (res.ok) {
      const data = (await res.json()) as { user: AuthUser; host: HostBrief };
      return { kind: "user", user: data.user, host: data.host ?? FALLBACK_HOST };
    }
    if (res.status === 401) {
      const data = (await res.json()) as { setup?: boolean; host?: HostBrief };
      return { kind: "anon", setup: !!data.setup, host: data.host ?? FALLBACK_HOST };
    }
  } catch {
    // an unreadable body counts as an unreachable server below
  }
  return { kind: "unreachable" };
}

export interface SetupInput {
  hostName: string;
  display: string;
  name: string;
  password: string;
  defaultAgent: string;
}

export const setup = (input: SetupInput) => json<{ ok: true }>("POST", "setup", input);
export const login = (name: string, password: string) => json<unknown>("POST", "login", { name, password });
export const logout = () => json<unknown>("POST", "logout").catch(() => null);
export const changePassword = (current: string, next: string) => json<unknown>("POST", "password", { current, new: next });
export const patchMe = (patch: { display?: string; defaultAgent?: string }) => json<AuthUser>("PATCH", "me", patch);

export const listUsers = () => json<UserRow[]>("GET", "users");
export const createUser = (input: { name: string; display: string; role: Role }) => json<{ tempPassword: string }>("POST", "users", input);
export const patchUser = (name: string, patch: { display?: string; role?: Role; disabled?: boolean; resetPassword?: boolean }) =>
  json<{ tempPassword?: string }>("PATCH", `users/${encodeURIComponent(name)}`, patch);
export const deleteUser = (name: string, home: "keep" | "delete") => json<unknown>("DELETE", `users/${encodeURIComponent(name)}?home=${home}`);

export interface HostInfoAdmin {
  name: string;
  version: string;
  /** `FLOWCODE_HOST_NAME` or `headless.json` fixes the name: it cannot be changed from here. */
  nameLocked: boolean;
  permissions: "auto" | "ask";
  tools: {
    enabled: boolean;
    open: boolean;
    openAutoAllow: boolean;
    call: boolean;
    delegate: boolean;
    messages: boolean;
    browserControl: boolean;
    delegateAgents: string[];
    maxParallel: number;
  };
}

/** Admin only: the host's name, version and its agent-tools policy (read from `headless.json`). */
export const getHost = () => json<HostInfoAdmin>("GET", "host");
/** Admin only: renames the host (`locked` when the environment or `headless.json` fixes the name). */
export const patchHost = (name: string) => json<{ name: string }>("PATCH", "host", { name });

export interface McpStatus {
  enabled: boolean;
  /** A space key is set: MCP belongs to Flow OS and cannot be turned off. */
  locked: boolean;
  tokenSource: "file" | "env" | "space";
  permissions: "auto" | "ask";
  sandboxes: { id: string; createdAt: number; running: number }[];
}

/** Admin only: the MCP server for other agents, without its token. */
export const getMcp = () => json<McpStatus>("GET", "mcp");
export const patchMcp = (patch: { enabled?: boolean; permissions?: McpStatus["permissions"] }) => json<McpStatus>("PATCH", "mcp", patch);
/** A POST even to read it, so the server's same-origin guard covers it (`locked` for a space key). */
export const mcpToken = (action: "reveal" | "regenerate") => json<{ token: string }>("POST", "mcp/token", { action });
export const deleteSandbox = (id: string) => json<unknown>("DELETE", `mcp/sandboxes/${encodeURIComponent(id)}`);

export const listSessions = () => json<SessionRow[]>("GET", "sessions");
export const closeSession = (id: string) => json<unknown>("DELETE", `sessions/${encodeURIComponent(id)}`);
export const pairDesktop = () => json<PairTicket>("POST", "pair-desktop");

/** The username rule the server enforces. */
export const USERNAME_RE = /^[a-z][a-z0-9_-]{1,31}$/;
export const MIN_PASSWORD = 10;

/** "Massimo Rossi" -> "massimo-rossi", reduced to what the username rule accepts ("" when nothing is left). */
export function deriveUsername(display: string): string {
  const base = display
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32);
  return base.length >= 2 ? base : "";
}

/** The two letters of an avatar: first letters of the first two words, else the first two letters. */
export function initials(display: string): string {
  const words = display.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const letters = words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2);
  return letters.toUpperCase();
}

/** A stable hue (0-359) from a name, for the avatar tint. */
export function avatarHue(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360;
  return h;
}
