import { describe, expect, it } from "vitest";
import { applyEvent, initialChat, parseWaits, CLEARED_EXT_METHOD, WAITS_EXT_METHOD, type ChatModelState, type Wait, type WaitJob } from "./chatModel";
import type { ChatEvent } from "./chatTypes";
import { lastToEnd, listedJobs, outputProgress, shownWaits, waitDuration, waitLabel, waitView } from "./waitView";

const MIN = 60_000;
const wait = (patch: Partial<Wait> = {}): Wait => ({ id: "cmd:t1", kind: "command", toolCallId: "t1", title: "npm run test", state: "running", startedAt: 0, endedAt: null, estimate: null, jobs: null, url: null, ...patch });
const job = (patch: Partial<WaitJob> = {}): WaitJob => ({ name: "build", state: "running", startedAt: 0, endedAt: null, stepsDone: 0, stepsTotal: 0, expectedMs: null, ...patch });
const est = { low: 8 * MIN, mid: 10 * MIN, high: 12 * MIN, runs: 12 };

describe("outputProgress", () => {
  it("reads percentages and counts, the last one winning", () => {
    expect(outputProgress("downloading 45%")).toEqual({ fraction: 0.45 });
    expect(outputProgress("Tests 318/1284")).toEqual({ fraction: 318 / 1284, n: 318, total: 1284 });
    expect(outputProgress("318 of 1284 files")).toMatchObject({ n: 318, total: 1284 });
    expect(outputProgress("90%\r12%")).toEqual({ fraction: 0.12 });
    expect(outputProgress("\x1b[32m[12/28]\x1b[0m Building")).toMatchObject({ n: 12, total: 28 });
    expect(outputProgress("5/20 tests")).toMatchObject({ n: 5, total: 20 });
    expect(outputProgress("done 3/4.")).toMatchObject({ n: 3, total: 4 });
  });
  it("rejects paths, dates, versions and glued fractions", () => {
    for (const text of ["src/1/2/file", "C:\\a\\1/2", "on 12/28", "2026/12/28", "at 01/05", "v1.2/3", "x1/2", "1/2x", "3/4.5", "5/1", "1/1", "150%", "v2.45%", "foo%20bar", "1 of 1"]) expect(outputProgress(text), text).toBeNull();
  });
  it("looks only at the end", () => {
    expect(outputProgress("50%\n" + "x".repeat(3000))).toBeNull();
  });
});

describe("waitView", () => {
  it("says only the elapsed time without a basis", () => {
    expect(waitView(wait(), 42_000)).toMatchObject({ pct: null, tone: "run", count: null, eta: { key: "since", params: { time: "42 s" } }, basis: { key: "basisNone" } });
  });
  it("rates from a count only past 3% and after 5 s", () => {
    expect(waitView(wait(), 4000, "50%").eta.key).toBe("since");
    expect(waitView(wait(), 10_000, "3%").eta.key).toBe("since");
    expect(waitView(wait(), 40_000, "1/2")).toMatchObject({ pct: 0.5, eta: { key: "aboutSec", params: { n: 40 } }, count: { key: "of", params: { n: 1, total: 2 } }, basis: { key: "basisOutput" } });
    expect(waitView(wait(), 60_000, "50%").eta).toEqual({ key: "aboutMinute" });
    expect(waitView(wait(), 5 * MIN, "50%").eta).toEqual({ key: "aboutMin", params: { n: 5 } });
    expect(waitView(wait(), 10_000, "100%").pct).toBe(0.99);
  });
  it("gives a range from the estimate, never 0 min, and goes amber past high", () => {
    const w = wait({ estimate: est });
    expect(waitView(w, 0)).toMatchObject({ pct: 0, eta: { key: "range", params: { a: 8, b: 12 } }, basis: { key: "basisRunsCmd", params: { n: 12 } } });
    expect(waitView(w, 8 * MIN).eta).toEqual({ key: "range", params: { a: 1, b: 4 } });
    expect(waitView(w, 11.5 * MIN).eta).toEqual({ key: "aboutMinute" });
    const late = waitView(w, 20 * MIN);
    expect(late).toMatchObject({ tone: "over", eta: { key: "over" } });
    expect(late.pct).toBeLessThan(1);
  });
  it("follows the slowest unfinished job of a CI run", () => {
    const jobs = [job({ state: "ok", endedAt: MIN }), job({ expectedMs: 3 * MIN }), job({ expectedMs: 6 * MIN })];
    const view = waitView(wait({ kind: "ci", jobs }), 2 * MIN);
    expect(view.pct).toBeCloseTo(1 / 3);
    expect(view.count).toEqual({ key: "jobs", params: { n: 1, total: 3 } });
    expect(view.eta.key).toBe("since");
    expect(waitView(wait({ kind: "ci", jobs: [job()] }), MIN).pct).toBeNull();
  });
  it("says the outcome once ended", () => {
    expect(waitView(wait({ state: "ok", endedAt: 9 * MIN }), 99 * MIN)).toMatchObject({ pct: 1, tone: "ok", eta: { key: "done", params: { time: "9 min" } } });
    expect(waitView(wait({ state: "failed", endedAt: 9 * MIN }), 99 * MIN).eta.key).toBe("failedAfter");
  });
});

describe("strip helpers", () => {
  it("names a wait in a few words", () => {
    expect(waitLabel({ kind: "ci", title: "CI · master" })).toBe("CI");
    expect(waitLabel({ kind: "command", title: "cd src-tauri && RUST_LOG=1 cargo test --lib" })).toBe("cargo test");
    expect(waitLabel({ kind: "command", title: "npm run build -- --x" })).toBe("npm run build");
    expect(waitLabel({ kind: "command", title: "./scripts/deploy.sh staging" })).toBe("deploy.sh");
  });
  it("picks the wait that ends last", () => {
    const short = waitView(wait(), 10_000, "50%");
    const long = waitView(wait({ estimate: est }), 10_000);
    expect(lastToEnd([short, long, waitView(wait(), 99 * MIN)])).toBe(long);
    expect(lastToEnd([])).toBeNull();
  });
  it("lists failed and running jobs first past six", () => {
    const jobs = [...Array.from({ length: 6 }, (_, i) => job({ name: `ok${i}`, state: "ok" })), job({ name: "run" }), job({ name: "bad", state: "failed" })];
    const { shown, more } = listedJobs(jobs);
    expect(shown.map((j) => j.name).slice(0, 2)).toEqual(["bad", "run"]);
    expect(more).toBe(2);
  });
  it("formats durations", () => {
    expect([waitDuration(40_000), waitDuration(200_000), waitDuration(9 * MIN), waitDuration(65 * MIN)]).toEqual(["40 s", "3 min 20 s", "9 min", "1 h 05 min"]);
  });
});

describe("_flowcode/waits", () => {
  let seq = 0;
  const ext = (params: unknown, method = WAITS_EXT_METHOD): ChatEvent => ({ kind: "ext", seq: ++seq, at: 10 * MIN, method, params }) as ChatEvent;
  const ci = wait({ id: "ci:1", kind: "ci", title: "CI · master", url: "https://example.com/run/1" });

  it("keeps the latest list, ignores malformed params and empties on /clear", () => {
    expect(initialChat().waits).toEqual([]);
    expect(parseWaits({ waits: [ci, { id: "x" }] })).toEqual([ci]);
    const s = applyEvent(initialChat(), ext({ waits: [ci] }));
    expect(applyEvent(s, ext("junk")).waits).toBe(s.waits);
    expect(applyEvent(s, ext({}, CLEARED_EXT_METHOD)).waits).toEqual([]);
  });
  it("leaves one line when a CI run ends, none for a command", () => {
    let s: ChatModelState = applyEvent(initialChat(), ext({ waits: [ci, wait()] }));
    const ended = { waits: [{ ...ci, state: "ok", endedAt: 9 * MIN }, wait({ state: "failed", endedAt: MIN })] };
    s = applyEvent(applyEvent(s, ext(ended)), ext(ended));
    expect(s.items).toMatchObject([{ type: "waitEnd", state: "ok", title: "CI · master", durationMs: 9 * MIN, url: ci.url }]);
    expect(s.items).toHaveLength(1);
  });
  it("does not cut the text the agent is writing", () => {
    const chunk = (t: string): ChatEvent => ({ kind: "update", seq: ++seq, at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } }) as ChatEvent;
    let s = applyEvent(applyEvent(initialChat(), ext({ waits: [ci] })), chunk("Aspet"));
    s = applyEvent(applyEvent(s, ext({ waits: [{ ...ci, state: "failed" }] })), chunk("to."));
    expect(s.items.map((i) => i.type)).toEqual(["agent", "waitEnd"]);
    expect(s.items[0]).toMatchObject({ text: "Aspetto." });
  });
});

describe("shownWaits", () => {
  const term = (output: string) => ({ id: "t1", shellId: null, command: "npm run dev", description: "", ownerId: null, running: true, output, startedAt: 0 });
  it("leaves a background command with no sign of an end to the terminals", () => {
    expect(shownWaits([wait()], [], [term("ready on :5173")])).toEqual([]);
    expect(shownWaits([wait()], [], [term("Tests 318/1284")])).toHaveLength(1);
    expect(shownWaits([wait({ estimate: est })], [], [term("")])).toHaveLength(1);
    expect(shownWaits([wait()], [], [])).toHaveLength(1);
    expect(shownWaits([wait({ id: "ci:1", kind: "ci" })], [], [term("")])).toHaveLength(1);
  });
});
