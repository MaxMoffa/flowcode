// Runs the canary checks of one agent CLI (installed, NOT logged in): node run.mjs <agent>
// Every check mirrors something the app relies on; the source reference is next to it.
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { IS_WIN, ROOT, acpInitialize, check, hasAll, readRepo, requireAll, run, which } from "./lib.mjs";

const agent = process.argv[2];
const results = [];
const SEMVER = /\d+\.\d+\.\d+/;
let version = "";

const anyOf = (text, alts) => alts.some((a) => text.includes(a));
const firstJson = (text, open, close) => {
  const a = text.indexOf(open);
  const b = text.lastIndexOf(close);
  if (a < 0 || b <= a) throw new Error(`no JSON ${open}...${close} in output:\n${text.slice(0, 2000)}`);
  return JSON.parse(text.slice(a, b + 1));
};
const trimDetail = (s) => s.trim().slice(0, 2500);

async function commonVersion(bin) {
  await check(results, agent, `${bin} --version`, async () => {
    const r = await run(bin, ["--version"], { timeoutMs: 60_000 });
    const m = r.out.match(SEMVER);
    if (!m) throw new Error(`no version in output (exit ${r.code}):\n${trimDetail(r.out)}`);
    version = m[0];
    return r.out.trim().split(/\r?\n/)[0];
  });
}

/** Help text of `bin args`, required to contain every needle. */
async function helpHas(name, bin, args, needles) {
  await check(results, agent, name, async () => {
    const r = await run(bin, args);
    requireAll(r.out, needles, `\`${[bin, ...args].join(" ")}\` (exit ${r.code})`);
  });
}

async function acp(name, bin, args, opts, verify) {
  await check(results, agent, name, async () => {
    const res = await acpInitialize(bin, args, opts);
    if (res.protocolVersion === undefined || res.protocolVersion === null) throw new Error(`initialize result without protocolVersion: ${JSON.stringify(res).slice(0, 1500)}`);
    if (verify) verify(res);
    return `protocolVersion ${res.protocolVersion}`;
  });
}

/** Largest regular file under `dir` (depth-limited), or null. */
function largestFile(dir, depth = 6) {
  let best = null;
  const walk = (d, n) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (n > 0) walk(p, n - 1); }
      else if (e.isFile()) {
        const size = statSync(p).size;
        if (!best || size > best.size) best = { path: p, size };
      }
    }
  };
  walk(dir, depth);
  return best;
}

async function claudeChecks() {
  await commonVersion("claude");
  // Flags the app passes (provider_launcher.rs, tab_agent_mode.rs, mcp config, dictation/cleanup.rs).
  await helpHas("claude --help flags", "claude", ["--help"], [
    "--resume", "--permission-mode", "--dangerously-skip-permissions", "--mcp-config", "--allowedTools",
    "--model", "--print", "--tools", "--no-session-persistence", "--output-format",
  ]);
  // plugins.rs: loggedIn is read from the JSON of `claude auth status`.
  await check(results, agent, "claude auth status", async () => {
    const r = await run("claude", ["auth", "status"]);
    const j = firstJson(r.out, "{", "}");
    if (j.loggedIn !== false) throw new Error(`expected loggedIn === false, got ${JSON.stringify(j.loggedIn)}:\n${trimDetail(r.out)}`);
  });
  // agents/claude.rs: the app lists subagents from this; a failure is treated as an empty list.
  await check(results, agent, "claude agents --json", async () => {
    const r = await run("claude", ["agents", "--json"]);
    if (r.code !== 0) return { warn: `exit ${r.code} (the app treats it as an empty list): ${trimDetail(r.out)}` };
    const j = JSON.parse(r.stdout);
    if (!Array.isArray(j)) throw new Error(`not a JSON array: ${trimDetail(r.stdout)}`);
  });
  // src/plugins/usage.ts fetchClaudeUsage: logged out, `/usage` must still read as "logged out" -
  // either a failing run whose error says so, or a successful one with no limit row and only the
  // per-session cost summary (the "(?:total|estimated) cost:" branch there; keep the two in sync).
  await check(results, agent, "claude -p /usage (logged out)", async () => {
    const r = await run("claude", ["-p", "/usage"], { timeoutMs: 90_000 });
    const errorSaysLoggedOut = r.code !== 0 && /not.{0,3}logged.?in|unauthoriz|\/login\b|auth(?:entication)? (?:failed|required|error)/i.test(r.out);
    const costSummaryOnly =
      r.code === 0 &&
      !/\d+\s*%\s*used/i.test(r.out) &&
      !/subscription|contributing to your limits/i.test(r.out) &&
      /(?:total|estimated) cost:/i.test(r.out);
    if (!errorSaysLoggedOut && !costSummaryOnly) {
      throw new Error(`output does not read as logged out (exit ${r.code}):\n${trimDetail(r.out)}`);
    }
  });
  // The /usage parser (src/plugins/usage.ts) reads these labels and separators out of the output of a
  // logged-in CLI, which we cannot run here: look for them in the native binary instead.
  if (process.platform === "linux") {
    await check(results, agent, "claude /usage labels in the native binary", async () => {
      const root = spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout.trim();
      const scope = path.join(root, "@anthropic-ai");
      const candidates = [];
      const walkDirs = (d, n) => {
        let entries;
        try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (!e.isDirectory()) continue;
          const p = path.join(d, e.name);
          if (/^claude-code-(linux|darwin|win32)/.test(e.name) && e.name.includes("linux")) candidates.push(p);
          else if (n > 0 && (e.name === "claude-code" || e.name === "node_modules" || e.name === "@anthropic-ai")) walkDirs(p, n - 1);
        }
      };
      walkDirs(scope, 3);
      let bin = null;
      for (const dir of candidates) {
        const f = largestFile(dir);
        if (f && (!bin || f.size > bin.size)) bin = f;
      }
      if (!bin) {
        const exe = path.join(scope, "claude-code", "bin", "claude.exe");
        try { if (statSync(exe).size > 10_000_000) bin = { path: exe, size: statSync(exe).size }; } catch { /* none */ }
      }
      if (!bin) throw new Error(`native claude binary not found under ${scope}`);
      const text = readFileSync(bin.path, "latin1");
      const missing = hasAll(text, ["Current session", "Current week (all models)", "% used", "resets "]);
      if (missing.length) throw new Error(`${bin.path} (${bin.size} bytes) lacks: ${missing.map((m) => `\`${m}\``).join(", ")}`);
      return `${path.basename(bin.path)} ${bin.size} bytes`;
    });
  }
}

/** The codex the app would hand to codex-acp as CODEX_PATH (chat/state.rs `local_codex`): codex.exe, then codex.cmd on Windows. */
function localCodexPath() {
  const hits = which("codex");
  if (!hits.length) return null;
  if (!IS_WIN) return hits[0];
  return hits.find((h) => /codex\.exe$/i.test(h)) ?? hits.find((h) => /codex\.cmd$/i.test(h)) ?? hits[0];
}

function versionAtLeast(have, min) {
  const a = have.split(".").map(Number);
  const b = min.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
}

async function codexChecks() {
  await commonVersion("codex");
  await check(results, agent, "codex --help commands", async () => {
    const r = await run("codex", ["--help"]);
    requireAll(r.out, ["resume", "login", "logout", "exec", "mcp"], "`codex --help`");
    return r.out.includes("--no-daemon") ? "--no-daemon present (the app adds it when found, plugins.rs)" : "--no-daemon absent";
  });
  // dictation/cleanup.rs: `codex exec --skip-git-repo-check -s read-only --ephemeral -o <file> -m <model> -`.
  await check(results, agent, "codex exec --help flags", async () => {
    const r = await run("codex", ["exec", "--help"]);
    requireAll(r.out, ["--skip-git-repo-check", "--ephemeral"], "`codex exec --help`");
    const short = [["--sandbox", "-s,"], ["--model", "-m,"], ["--output-last-message", "-o,"]];
    const lost = short.filter((alts) => !anyOf(r.out, alts)).map((alts) => alts[0]);
    if (lost.length) throw new Error(`\`codex exec --help\` lacks (long and short form): ${lost.join(", ")}\n${trimDetail(r.out)}`);
  });
  // provider_auth.rs / provider_auth_keys.rs.
  await helpHas("codex login --help flags", "codex", ["login", "--help"], ["--device-auth", "--with-api-key"]);
  // plugins.rs: matched against the English text.
  await check(results, agent, "codex login status (logged out)", async () => {
    const r = await run("codex", ["login", "status"]);
    if (!r.out.toLowerCase().includes("not logged in")) throw new Error(`no "not logged in" (exit ${r.code}):\n${trimDetail(r.out)}`);
  });
  const state = readRepo("src-tauri/src/chat/state.rs");
  const min = state.match(/const MIN_LOCAL_CODEX: &str = "([\d.]+)"/)?.[1];
  await check(results, agent, "codex >= MIN_LOCAL_CODEX", async () => {
    if (!min) throw new Error("MIN_LOCAL_CODEX not found in src-tauri/src/chat/state.rs");
    if (!versionAtLeast(version, min)) throw new Error(`codex ${version} is older than MIN_LOCAL_CODEX ${min}`);
    return `${version} >= ${min}`;
  });
  const spec = readRepo("src-tauri/src/acp_adapters.rs").match(/"codex" => Some\("(@agentclientprotocol\/codex-acp@[\d.]+)"\)/)?.[1];
  await check(results, agent, "codex-acp initialize", async () => {
    if (!spec) throw new Error("pinned codex-acp spec not found in src-tauri/src/acp_adapters.rs");
    const codexPath = localCodexPath();
    if (!codexPath) throw new Error("codex not found on PATH");
    const res = await acpInitialize("npx", ["-y", "--ignore-scripts", spec], { env: { CODEX_PATH: codexPath } });
    if (res.protocolVersion == null) throw new Error(`no protocolVersion: ${JSON.stringify(res).slice(0, 1500)}`);
    if (!Array.isArray(res.authMethods) || !res.authMethods.some((m) => /^chat-?gpt$/.test(m?.id ?? ""))) {
      throw new Error(`authMethods lacks a ChatGPT sign-in (id chat-gpt): ${JSON.stringify(res.authMethods)}`);
    }
    return `${spec} with CODEX_PATH=${codexPath}, protocolVersion ${res.protocolVersion}`;
  });
  // The /status limits parser (src/plugins/codexStatus.ts) against the snapshots upstream ships with this release.
  if (process.platform === "linux") {
    await check(results, agent, "codex /status upstream snapshots", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "codex-snap-"));
      const snap = await run("node", [path.join(ROOT, "scripts/canary/codex-snapshots.mjs"), version, dir], { timeoutMs: 300_000 });
      if (snap.code !== 0) throw new Error(`snapshot download failed:\n${trimDetail(snap.out)}`);
      const t = await run("npx", ["vitest", "run", "src/plugins/codexStatus.upstream.test.ts"], { cwd: ROOT, env: { CODEX_SNAPSHOT_DIR: dir }, timeoutMs: 300_000 });
      if (t.code !== 0) throw new Error(`vitest failed:\n${t.out.slice(-2500)}`);
      return snap.stdout.trim();
    });
  }
}

async function geminiChecks() {
  await commonVersion("gemini");
  // chat/launch.rs launches `gemini --experimental-acp`; tabHelpers.ts resumes with `--resume`.
  await check(results, agent, "gemini --help flags", async () => {
    const r = await run("gemini", ["--help"]);
    requireAll(r.out, ["--resume"], "`gemini --help`");
    if (!r.out.includes("--experimental-acp")) {
      throw new Error(r.out.includes("--acp") ? "`--experimental-acp` was renamed to `--acp` (our launch is in src-tauri/src/chat/launch.rs)" : `\`--experimental-acp\` is gone:\n${trimDetail(r.out)}`);
    }
  });
  await acp("gemini --experimental-acp initialize", "gemini", ["--experimental-acp"]);
}

async function opencodeChecks() {
  await commonVersion("opencode");
  // agent_updates.rs (upgrade), tabHelpers.ts (--session), opencode.rs (acp, auth, --standalone).
  await check(results, agent, "opencode --help commands", async () => {
    const r = await run("opencode", ["--help"]);
    requireAll(r.out, ["acp", "auth", "run", "upgrade", "--session"], "`opencode --help`");
    const detail = [];
    if (!/^\s+opencode api\b/m.test(r.out) && !r.out.includes(" api ")) {
      // `api` may be hidden from the main help: ask it directly (used for console usage, opencode.rs).
      const a = await run("opencode", ["api", "--help"]);
      if (!/api/i.test(a.out) || (/unknown|not found|unrecognized/i.test(a.out) && a.code !== 0)) throw new Error(`no \`opencode api\` command:\n${trimDetail(a.out)}`);
      detail.push("api only via `opencode api --help`");
    }
    if (!r.out.includes("--standalone")) return { warn: "`--standalone` missing from `opencode --help` (used for named profiles)" };
    return detail.join("; ");
  });
  // dictation/cleanup.rs: `opencode run --archived --format default --model ...`.
  await helpHas("opencode run --help flags", "opencode", ["run", "--help"], ["--format", "--model", "--archived"]);
  // opencode.rs list_json: first `[` or `{` of the output, run from a neutral cwd.
  await check(results, agent, "opencode auth list --format json", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "oc-cwd-"));
    const r = await run("opencode", ["auth", "list", "--format", "json"], { cwd, timeoutMs: 60_000 });
    const start = r.out.search(/[[{]/);
    if (start < 0) throw new Error(`no JSON in output (exit ${r.code}):\n${trimDetail(r.out)}`);
    try { JSON.parse(r.out.slice(start)); } catch (e) { throw new Error(`unparseable JSON (${e}):\n${trimDetail(r.out)}`); }
  });
  await acp("opencode acp initialize", "opencode", ["acp"]);
}

async function clineChecks() {
  await commonVersion("cline");
  // chat/launch.rs (--acp), tabHelpers.ts (--id), cline.rs (auth).
  await helpHas("cline --help flags", "cline", ["--help"], ["--acp", "--id", "auth"]);
  await acp("cline --acp initialize", "cline", ["--acp"]);
}

async function vibeChecks() {
  await commonVersion("vibe");
  // tabHelpers.ts (--resume), cliInfo.ts (vibe --setup).
  await helpHas("vibe --help flags", "vibe", ["--help"], ["--resume", "--setup"]);
  // provider_auth.rs read_vibe: browser sign-in is offered as the `browser-auth-delegated` auth method.
  await acp("vibe-acp initialize", "vibe-acp", [], { clientMeta: { "browser-auth-delegated": true } }, (res) => {
    if (!Array.isArray(res.authMethods) || !res.authMethods.some((m) => m?.id === "browser-auth-delegated")) {
      throw new Error(`authMethods lacks id "browser-auth-delegated": ${JSON.stringify(res.authMethods)}`);
    }
  });
}

const CHECKS = { claude: claudeChecks, codex: codexChecks, gemini: geminiChecks, opencode: opencodeChecks, cline: clineChecks, vibe: vibeChecks };
if (!CHECKS[agent]) {
  console.error(`usage: run.mjs <${Object.keys(CHECKS).join("|")}>`);
  process.exit(2);
}

await CHECKS[agent]();

const osName = process.env.RUNNER_OS ? { Linux: "ubuntu-latest", Windows: "windows-latest", macOS: "macos-latest" }[process.env.RUNNER_OS] ?? process.env.RUNNER_OS : process.platform;
const icon = { ok: "OK  ", warn: "WARN", fail: "FAIL" };
console.log(`\nagent canary: ${agent} ${version || "?"} on ${osName}`);
for (const r of results) console.log(`${icon[r.status]} ${r.name}${r.detail ? ` - ${r.detail.split("\n")[0].slice(0, 200)}` : ""}`);
const failed = results.filter((r) => r.status === "fail");
for (const r of failed) console.log(`\n--- ${r.name} ---\n${r.detail}`);

if (process.env.GITHUB_STEP_SUMMARY) {
  const md = [`### ${agent} ${version || "?"} on ${osName}`, "", "| | Check | Detail |", "|---|---|---|"];
  for (const r of results) md.push(`| ${r.status} | ${r.name} | ${r.detail.split("\n")[0].replace(/\|/g, "\\|").slice(0, 200)} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join("\n") + "\n\n");
}
writeFileSync(`canary-report-${agent}-${osName}.json`, JSON.stringify({ agent, os: osName, version, results }, null, 2));
process.exit(failed.length ? 1 : 0);
