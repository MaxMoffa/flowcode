// Shared helpers for the agent canary (see .github/workflows/agent-canary.yml).
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const IS_WIN = process.platform === "win32";
process.noDeprecation = true; // DEP0190: our args never hold spaces or shell specials

export function readRepo(rel) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

function baseEnv(extra) {
  return { ...process.env, DISABLE_AUTOUPDATER: "1", NO_COLOR: "1", CI: "1", ...(extra ?? {}) };
}

/** Kills a child and everything it started. */
export function killTree(child) {
  if (!child?.pid) return;
  try {
    if (IS_WIN) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

function launch(bin, args, env, cwd, shell = IS_WIN) {
  // npm global bins are .cmd shims on Windows: they need a shell (args here never hold spaces or specials).
  return spawn(bin, args, { env: baseEnv(env), cwd, shell, detached: !IS_WIN, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

/** Runs a command to completion: `{ code, stdout, stderr, out }`. Never hangs (killed after `timeoutMs`). */
export function run(bin, args = [], { env, cwd, timeoutMs = 60_000, input, shell } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;
    let child;
    let timer;
    const done = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (timedOut) stderr += `\n[canary] timed out after ${timeoutMs} ms`;
      resolve({ code: timedOut ? -1 : code ?? -1, stdout, stderr, out: stdout + stderr });
    };
    try {
      child = launch(bin, args, env, cwd, shell);
    } catch (e) {
      stderr = String(e);
      done(-1);
      return;
    }
    timer = setTimeout(() => { timedOut = true; killTree(child); setTimeout(() => done(-1), 2000); }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdin.on("error", () => { /* closed early */ });
    child.on("error", (e) => { stderr += String(e); done(-1); });
    child.on("close", done);
    child.stdin.end(input);
  });
}

/**
 * Starts an ACP agent over stdio and sends `initialize` like the app does
 * (src-tauri/src/chat/state.rs `handshake`, protocol v1). Returns the result object.
 * `clientMeta` is merged into `clientCapabilities._meta`.
 */
export function acpInitialize(bin, args = [], { env, clientMeta, timeoutMs = 90_000 } = {}) {
  const params = {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { compaction: {} },
      elicitation: { form: {} },
      _meta: { "subagent-transcript": true, ...(clientMeta ?? {}) },
    },
    clientInfo: { name: "flowcode-canary", version: "0.0.0" },
  };
  return new Promise((resolve, reject) => {
    let stderr = "";
    let buf = "";
    let child;
    let settled = false;
    let timer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child);
      fn(value);
    };
    try {
      child = launch(bin, args, env, undefined);
    } catch (e) {
      reject(new Error(String(e)));
      return;
    }
    timer = setTimeout(() => finish(reject, new Error(`initialize timed out after ${timeoutMs} ms\n${stderr.slice(-2000)}`)), timeoutMs);
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => finish(reject, new Error(`${e}\n${stderr.slice(-2000)}`)));
    child.on("close", (code) => finish(reject, new Error(`agent exited (${code}) before answering initialize\n${stderr.slice(-2000)}`)));
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== 1) continue;
        if (msg.error) finish(reject, new Error(`initialize error: ${JSON.stringify(msg.error)}\n${stderr.slice(-2000)}`));
        else finish(resolve, msg.result ?? {});
      }
    });
    child.stdin.on("error", () => { /* surfaced by close */ });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) + "\n");
  });
}

/** Records one check. `fn` returns nothing / a string / `{ detail }` / `{ warn }`, or throws (fail). */
export async function check(results, agent, name, fn) {
  try {
    const r = await fn();
    if (r && typeof r === "object" && r.warn) results.push({ agent, name, status: "warn", detail: String(r.warn) });
    else results.push({ agent, name, status: "ok", detail: typeof r === "string" ? r : r?.detail ?? "" });
  } catch (e) {
    results.push({ agent, name, status: "fail", detail: String(e?.message ?? e) });
  }
}

/** The needles `text` does not contain. */
export function hasAll(text, needles) {
  return needles.filter((n) => !text.includes(n));
}

/** Throws if `text` lacks any needle, with the output as detail. */
export function requireAll(text, needles, what) {
  const missing = hasAll(text, needles);
  if (missing.length) throw new Error(`${what}: missing ${missing.map((m) => "`" + m + "`").join(", ")}\n--- output ---\n${text.slice(0, 2500)}`);
}

/** Absolute paths of a command on PATH (in PATH order), or []. */
export function which(name) {
  const r = spawnSync(IS_WIN ? "where" : "which", [name], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return [];
  return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/** Fetches JSON, retrying twice. */
export async function getJson(url) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw last;
}
