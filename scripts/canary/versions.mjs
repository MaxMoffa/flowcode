// Prints the latest published version of each agent CLI as JSON.
// Package names mirror src-tauri/src/agent_updates.rs (SPECS, PYPI_PACKAGE).
import { pathToFileURL } from "node:url";
import { getJson } from "./lib.mjs";

export const NPM = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  gemini: "@google/gemini-cli",
  opencode: "@opencode/cli",
  cline: "cline",
};

export async function latestVersions() {
  const out = {};
  await Promise.all([
    ...Object.entries(NPM).map(async ([id, pkg]) => {
      out[id] = (await getJson(`https://registry.npmjs.org/${pkg.replace("/", "%2F")}/latest`)).version;
    }),
    getJson("https://pypi.org/pypi/mistral-vibe/json").then((j) => { out.vibe = j.info.version; }),
  ]);
  return Object.fromEntries(["claude", "codex", "gemini", "opencode", "cline", "vibe"].map((k) => [k, out[k]]));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await latestVersions()));
}
