import { afterEach, describe, expect, it } from "vitest";
import { acquireStart, resetStartQueue } from "./startQueue";

const flush = () => new Promise((r) => setTimeout(r, 0));
const started = async (slot: { ready: Promise<void> }) => {
  let done = false;
  void slot.ready.then(() => (done = true));
  await flush();
  return done;
};

describe("startQueue", () => {
  afterEach(resetStartQueue);

  it("starts a visible chat at once and holds hidden ones until it is up", async () => {
    const front = acquireStart(true);
    const a = acquireStart(false);
    const b = acquireStart(false);
    expect(await started(front)).toBe(true);
    expect(await started(a)).toBe(false);
    front.release();
    expect(await started(a)).toBe(true);
    expect(await started(b)).toBe(false);
    a.release();
    expect(await started(b)).toBe(true);
  });

  it("starts a hidden chat when its tab comes to the front", async () => {
    const front = acquireStart(true);
    const a = acquireStart(false);
    expect(await started(a)).toBe(false);
    a.setVisible(true);
    expect(await started(a)).toBe(true);
    front.release();
  });

  it("a released waiting chat frees its place and never hangs", async () => {
    const first = acquireStart(false);
    const second = acquireStart(false);
    const third = acquireStart(false);
    expect(await started(first)).toBe(true);
    second.release();
    first.release();
    expect(await started(third)).toBe(true);
  });
});
