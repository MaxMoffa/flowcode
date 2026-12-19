// What Flowcode tells Flow's agent about the screen is cleaned first: no secret leaves in a `view` or an action's
// answer. Mirrors src-tauri/src/headless/space/redact.rs (same prefixes, same shapes); keep the two in step.

export const HIDDEN = "[hidden]";

/** Prefixes of the tokens services hand out; a run that starts with one and holds a digit is a token. */
const PREFIXES = ["sk-", "sk_", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "glpat-", "xox", "xapp-", "AKIA", "ASIA", "AIza", "eyJ", "pk_live", "rk_live"];

const isTokenChar = (c: string) => /[A-Za-z0-9_+-]/.test(c);

function looksSecret(run: string): boolean {
  if (!/[0-9]/.test(run) || !/[A-Za-z]/.test(run)) return false;
  if (run.length >= 12 && PREFIXES.some((p) => run.startsWith(p))) return true;
  // A long run of mixed characters: hex, base64, a random id. Words and file names repeat their letters.
  return run.length >= 24 && new Set(run).size >= 10;
}

/** `text` with the known secrets and everything shaped like a token replaced by `[hidden]`. */
export function scrub(text: string, secrets: readonly string[] = []): string {
  let rest = text;
  for (const secret of secrets) if (secret.length >= 4) rest = rest.split(secret).join(HIDDEN);
  let out = "";
  let run = "";
  let afterBearer = false;
  const flush = () => {
    if (!run) return;
    const hide = looksSecret(run) || (afterBearer && run.length >= 6);
    afterBearer = run.toLowerCase() === "bearer";
    out += hide ? HIDDEN : run;
    run = "";
  };
  for (const c of rest) {
    if (isTokenChar(c)) run += c;
    else {
      flush();
      // A space between "Bearer" and its token keeps the state; anything else ends it.
      if (!/\s/.test(c)) afterBearer = false;
      out += c;
    }
  }
  flush();
  return out;
}

/** One line, at most `max` characters: whitespace collapsed, a cut marked with an ellipsis. */
export function clip(text: string, max: number): string {
  const line = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = [...line];
  return chars.length <= max ? line : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** `scrub`, then `clip`: what an agent's or a user's words become on their way to Flow. */
export const clean = (text: string, max: number, secrets: readonly string[] = []): string => clip(scrub(text, secrets), max);

/** Several lines kept as lines (a terminal's tail), each scrubbed and cut to `maxLine`. */
export function cleanLines(text: string, maxLine: number): string {
  return text
    .split("\n")
    .map((l) => scrub(l.trimEnd(), []).slice(0, maxLine))
    .join("\n");
}
