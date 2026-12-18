/** The profile changes the phone can ask for (see docs/remote-protocol.md,
 * `profile`). The backend already checks shapes and lengths; this re-checks
 * what the desktop acts on, and is pure so it can be unit-tested. */

import { isAgentCli, type AgentCli } from "../../shared/agentRegistry";

type ProfileCli = AgentCli;

type ProfileOp =
  | { op: "create"; name: string; color: string; copySettings: boolean }
  | { op: "update"; id: string; name: string; color: string }
  | { op: "delete"; id: string; deleteFiles: boolean }
  /** `id` null = the default profile. */
  | { op: "login"; id: string | null; cli: ProfileCli }
  | { op: "logout"; id: string | null; cli: ProfileCli }
  /** `accountRemove`: `ref` null = the default profile's main account. */
  | { op: "accountRemove"; ref: string | null; cli: ProfileCli }
  | { op: "entriesSet"; id: string | null; entries: { cli: ProfileCli; account: string; rotate: boolean }[] };

const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_NAME = 64;
const MAX_REF = 128;
const MAX_ENTRIES = 64;
const ACCOUNT = /^(main|a\d{1,3})$/;

const isStr = (v: unknown): v is string => typeof v === "string";

/** The operation in `payload`, or null when it is malformed. The name and color are re-validated by the backend (`profiles.rs`) when applied. */
export function parseProfileOp(payload: unknown): ProfileOp | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const name = isStr(p.name) ? p.name.trim() : "";
  const nameOk = name.length > 0 && name.length <= MAX_NAME;
  const colorOk = isStr(p.color) && COLOR.test(p.color);
  const id = isStr(p.id) && p.id.length > 0 && p.id.length <= MAX_NAME ? p.id : null;
  switch (p.op) {
    case "create":
      return nameOk && colorOk ? { op: "create", name, color: p.color as string, copySettings: p.copySettings !== false } : null;
    case "update":
      return id && nameOk && colorOk ? { op: "update", id, name, color: p.color as string } : null;
    case "delete":
      return id ? { op: "delete", id, deleteFiles: p.deleteFiles === true } : null;
    case "login":
    case "logout":
      // An empty id is the default profile; a malformed one is not.
      if (!isAgentCli(p.cli) || !isStr(p.id) || p.id.length > MAX_NAME) return null;
      return { op: p.op, id: p.id === "" ? null : p.id, cli: p.cli as ProfileCli };
    case "accountRemove":
      if (!isAgentCli(p.cli) || !isStr(p.ref) || p.ref.length > MAX_REF) return null;
      return { op: "accountRemove", ref: p.ref === "" ? null : p.ref, cli: p.cli as ProfileCli };
    case "entriesSet": {
      if (!isStr(p.id) || p.id.length > MAX_NAME || !Array.isArray(p.entries) || p.entries.length > MAX_ENTRIES) return null;
      const entries: { cli: ProfileCli; account: string; rotate: boolean }[] = [];
      for (const raw of p.entries as unknown[]) {
        const e = raw as Record<string, unknown> | null;
        if (!e || !isAgentCli(e.cli) || !isStr(e.account) || !ACCOUNT.test(e.account) || typeof e.rotate !== "boolean") return null;
        entries.push({ cli: e.cli as ProfileCli, account: e.account, rotate: e.rotate });
      }
      return { op: "entriesSet", id: p.id === "" ? null : p.id, entries };
    }
    default:
      return null;
  }
}
