import { describe, expect, it } from "vitest";
import { initialChat } from "../chat/chatModel";
import { echoLanded, echoShown, withEcho, type Echo } from "./optimisticEcho";

const echo: Echo = { text: "hi", files: [{ id: "1", name: "a.png", mime: "image/png" }], afterSeq: 5, acked: false };

describe("optimisticEcho", () => {
  it("lands on a newer user event or an exit", () => {
    expect(echoLanded(echo, [{ kind: "user", seq: 5, text: "hi" }])).toBe(false);
    expect(echoLanded(echo, [{ kind: "user", seq: 6, text: "hi" }])).toBe(true);
    expect(echoLanded(echo, [{ kind: "user", seq: 6, text: " hi " }])).toBe(true);
    expect(echoLanded(echo, [{ kind: "user", seq: 6, text: "other" }])).toBe(false);
    expect(echoLanded(echo, [{ kind: "agent", seq: 9 }])).toBe(false);
    expect(echoLanded(echo, [{ kind: "exit", seq: 1 }])).toBe(true);
  });

  it("appends a pending user item and shows the turn as started", () => {
    const m = withEcho({ ...initialChat(), status: "idle" }, "idle", echo);
    const last = m.items[m.items.length - 1];
    expect(last).toMatchObject({ type: "user", id: "user-echo", text: "hi", pending: true, attachments: ["a.png"] });
    expect(m.status).toBe("busy");
  });

  it("does not duplicate a message the model already has", () => {
    const base = { ...initialChat(), items: [{ type: "user" as const, id: "user-7", text: "hi" }] };
    expect(echoShown(base, echo)).toBe(true);
    expect(withEcho(base, "idle", echo).items).toHaveLength(1);
    const old = { ...initialChat(), items: [{ type: "user" as const, id: "user-3", text: "hi" }] };
    expect(withEcho(old, "idle", echo).items).toHaveLength(2);
  });

  it("without an echo only adjusts the status", () => {
    const m = initialChat();
    expect(withEcho(m, m.status, null)).toBe(m);
    expect(withEcho(m, "busy", null).status).toBe("busy");
  });
});
