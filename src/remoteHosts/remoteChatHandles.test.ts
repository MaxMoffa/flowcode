import { describe, expect, it, vi } from "vitest";
import { registerRemoteChatClear, requestRemoteChatClear } from "./remoteChatHandles";

describe("remoteChatHandles", () => {
  it("returns false when nothing is registered", () => {
    expect(requestRemoteChatClear("h", "c")).toBe(false);
  });

  it("calls only the most recent clear and forgets it on unregister", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = registerRemoteChatClear("h", "c", a);
    const offB = registerRemoteChatClear("h", "c", b);
    expect(requestRemoteChatClear("h", "c")).toBe(true);
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveBeenCalled();
    offB();
    expect(requestRemoteChatClear("h", "c")).toBe(true);
    expect(a).toHaveBeenCalledTimes(1);
    offA();
    expect(requestRemoteChatClear("h", "c")).toBe(false);
  });

  it("keys by host and chat", () => {
    const a = vi.fn();
    const off = registerRemoteChatClear("h1", "c", a);
    expect(requestRemoteChatClear("h2", "c")).toBe(false);
    off();
  });
});
