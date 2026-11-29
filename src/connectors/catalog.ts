import type { MessageKey } from "../i18n";
import type { ServerDef } from "./connectorsApi";

/** A server offered in the "Scegli" step. Nothing here is stored: choosing one just prefills the server's definition. */
export interface CatalogItem {
  id: string;
  name: string;
  note: MessageKey;
  color: string;
  letter: string;
  /** browser = the agent signs in itself the first time; key = an env var holds a secret; local = a command only. */
  auth: "browser" | "key" | "local";
  def: ServerDef;
  /** The env var that takes the key (auth "key"). */
  envKey?: string;
  /** An example value inside the command that the user must replace: the dialog does not go on while it is still there. */
  placeholder?: string;
}

const PG_PLACEHOLDER = "postgresql://USER:PASSWORD@HOST/DATABASE";

export const CATALOG: readonly CatalogItem[] = [
  { id: "github", name: "GitHub", note: "connectors.catalog.github", color: "#3a3f46", letter: "G", auth: "browser", def: { kind: "remote", url: "https://api.githubcopilot.com/mcp/" } },
  { id: "linear", name: "Linear", note: "connectors.catalog.linear", color: "#5e6ad2", letter: "L", auth: "browser", def: { kind: "remote", url: "https://mcp.linear.app/mcp" } },
  { id: "notion", name: "Notion", note: "connectors.catalog.notion", color: "#6b6b6b", letter: "N", auth: "browser", def: { kind: "remote", url: "https://mcp.notion.com/mcp" } },
  { id: "sentry", name: "Sentry", note: "connectors.catalog.sentry", color: "#5d4a8a", letter: "S", auth: "browser", def: { kind: "remote", url: "https://mcp.sentry.dev/mcp" } },
  {
    id: "context7",
    name: "context7",
    note: "connectors.catalog.context7",
    color: "#444",
    letter: "C",
    auth: "key",
    envKey: "CONTEXT7_API_KEY",
    def: { kind: "local", command: "npx", args: ["-y", "@upstash/context7-mcp"], env: [["CONTEXT7_API_KEY", ""]] },
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    note: "connectors.catalog.postgres",
    color: "#336791",
    letter: "P",
    auth: "local",
    placeholder: PG_PLACEHOLDER,
    def: { kind: "local", command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", PG_PLACEHOLDER] },
  },
];

const PALETTE = ["#3a3f46", "#5e6ad2", "#2f7d5b", "#a259ff", "#336791", "#c9975a", "#2f6fd1", "#b48ead"];

/** The tile colour and letter of a server by name: the catalog's own, else a stable pick. */
export function logoOf(name: string): { color: string; letter: string } {
  const item = CATALOG.find((c) => c.id === name.toLowerCase());
  if (item) return { color: item.color, letter: item.letter };
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { color: PALETTE[h % PALETTE.length], letter: (name[0] ?? "?").toUpperCase() };
}

/** Splits a typed command line into command + args (quotes group words). */
export function splitCommand(line: string): { command: string; args: string[] } {
  const parts: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) parts.push(m[1] ?? m[2] ?? m[3]);
  return { command: parts[0] ?? "", args: parts.slice(1) };
}
