import { describe, expect, it, vi } from "vitest";

vi.mock("../web/isWeb", () => ({ isWeb: true, WEB_HOST_ID: "container" }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.reject(new Error("must not be called"))) }));
vi.stubGlobal("location", { origin: "http://box:7777" });

import { browserPageFileUrl, chatFileUrl, tunnelUrl } from "./remoteTunnel";

describe("tunnel urls in the web build", () => {
  it("maps loopback addresses to /t/port", async () => {
    expect(await tunnelUrl("container", "http://localhost:3000/app/x?y=1#z")).toBe("http://box:7777/t/port/3000/app/x?y=1#z");
  });
  it("leaves external addresses alone", async () => {
    expect(await tunnelUrl("container", "https://example.com/a")).toBe("https://example.com/a");
  });
  it("maps chat and page files", async () => {
    expect(await chatFileUrl("container", "c1", "dir/a b.html")).toBe("http://box:7777/t/chat/c1/dir/a%20b.html");
    expect(await browserPageFileUrl("container", "p1", "a b.html")).toBe("http://box:7777/t/page/p1/a%20b.html");
  });
});
