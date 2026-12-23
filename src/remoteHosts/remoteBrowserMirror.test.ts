import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown) => 41000);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string, args?: unknown) => invoke(cmd, args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import { browserTabsSnapshot, closePage, dropMirroredPages, getBrowser, navigatePage, openUrlOnMirrorHost, restorePages, closePages, setMirrorHooks, upsertMirroredPage, type MirrorTag } from "../browser/browserStore";
import { remotePageOf, setRemoteEnd } from "../browser/remotePages";
import { createTargetCache, mirrorKey, mirrorTarget } from "./remoteBrowserMirror";

const tag = (remoteId: string, key = "k"): MirrorTag => ({ hostId: "h1", remoteId, key });

describe("a remote browser tab as a page here", () => {
  beforeEach(() => {
    invoke.mockClear();
    dropMirroredPages("h1");
    dropMirroredPages("h2");
  });

  it("keys change exactly when the page changes", () => {
    expect(mirrorKey({ id: "p", kind: "url", url: "http://a", canBack: false, canForward: true })).toBe(mirrorKey({ id: "p", kind: "url", url: "http://a", canBack: true, canForward: false }));
    expect(mirrorKey({ id: "p", kind: "url", url: "http://a", canBack: false, canForward: false })).not.toBe(mirrorKey({ id: "p", kind: "url", url: "http://b", canBack: false, canForward: false }));
  });

  it("asks for a tunnel again only for tabs whose key changed (or when forced)", async () => {
    const calls: string[] = [];
    const cache = createTargetCache(async (page) => {
      calls.push(page.id);
      return { kind: "url", url: "http://localhost:41000/" };
    });
    const tab = (url: string, canBack = false) => ({ id: "p1", kind: "url" as const, url, canBack, canForward: false });
    await cache.get(tab("http://localhost:3000/"));
    await cache.get(tab("http://localhost:3000/", true));
    expect(calls).toEqual(["p1"]);
    await cache.get(tab("http://localhost:3001/"));
    expect(calls).toEqual(["p1", "p1"]);
    await cache.get(tab("http://localhost:3001/"), true);
    expect(calls).toHaveLength(3);
    cache.keep(new Set());
    await cache.get(tab("http://localhost:3001/"));
    expect(calls).toHaveLength(4);
  });

  it("opens loopback pages and files of the page's folder through a tunnel, external ones directly", async () => {
    expect(await mirrorTarget("h1", { id: "p1", kind: "url", url: "http://localhost:3000/x?y=1", canBack: false, canForward: false })).toEqual({ kind: "url", url: "http://localhost:41000/x?y=1" });
    expect(invoke).toHaveBeenLastCalledWith("remote_host_tunnel", { id: "h1", port: 3000 });
    expect(await mirrorTarget("h1", { id: "p2", kind: "url", url: "https://example.com/", canBack: false, canForward: false })).toEqual({ kind: "url", url: "https://example.com/" });
    expect(await mirrorTarget("h1", { id: "p3", kind: "file", path: "C:\\proj\\my page.html" })).toEqual({ kind: "url", url: "http://localhost:41000/my%20page.html" });
    expect(invoke).toHaveBeenLastCalledWith("remote_host_tunnel", { id: "h1", pageId: "p3" });
    expect(await mirrorTarget("h1", { id: "p4", kind: "pdf", src: "/home/me/doc.pdf" })).toEqual({ kind: "pdf", src: "http://localhost:41000/doc.pdf" });
    expect(await mirrorTarget("h1", { id: "p5", kind: "pdf", src: "https://example.com/a.pdf" })).toEqual({ kind: "pdf", src: "https://example.com/a.pdf" });
  });

  it("updates a mirrored page in place when the other PC navigates, and ignores our own changes", () => {
    const id = upsertMirroredPage(tag("p1", "url|a"), { kind: "url", url: "http://localhost:41000/" });
    expect(upsertMirroredPage(tag("p1", "url|a"), { kind: "url", url: "http://localhost:41000/" })).toBe(id);
    const page = () => getBrowser().pages.find((p) => p.id === id);
    expect(page()).toMatchObject({ requestedUrl: "http://localhost:41000/" });
    expect(upsertMirroredPage(tag("p1", "url|b"), { kind: "url", url: "http://localhost:41000/b" })).toBe(id);
    expect(page()).toMatchObject({ requestedUrl: "http://localhost:41000/b", mirror: { key: "url|b" } });
  });

  it("reloads a page whose tunnel moved even when the other PC did not change it", () => {
    const id = upsertMirroredPage(tag("p1", "url|a"), { kind: "url", url: "http://localhost:41000/" });
    const page = () => getBrowser().pages.find((p) => p.id === id);
    expect(upsertMirroredPage(tag("p1", "url|a"), { kind: "url", url: "http://localhost:42000/" })).toBe(id);
    expect(page()).toMatchObject({ requestedUrl: "http://localhost:42000/", mirror: { key: "url|a", local: "http://localhost:42000/" } });
  });

  it("maps the tunnel address back to the other PC's, and shows it that way", () => {
    setRemoteEnd(41000, { hostId: "h1", port: 3000 });
    setRemoteEnd(41001, { hostId: "h2", port: 443 });
    setRemoteEnd(41002, { hostId: "h1", port: null });
    expect(remotePageOf("http://localhost:41000/x?y=1#z")).toEqual({ hostId: "h1", local: 41000, port: 3000, address: "http://localhost:3000/x?y=1#z" });
    expect(remotePageOf("http://127.0.0.1:41000/x")?.address).toBe("http://127.0.0.1:3000/x");
    expect(remotePageOf("https://localhost:41001/")?.address).toBe("https://localhost/");
    expect(remotePageOf("http://localhost:41002/docs/my%20page.html")).toMatchObject({ port: null, address: "docs/my page.html" });
    expect(remotePageOf("http://localhost:41002/")?.address).toBe("index.html");
    expect(remotePageOf("http://localhost:5000/x")).toBeNull();
    expect(remotePageOf("https://example.com:41000/")).toBeNull();
  });

  it("drops what the other PC closed or left, without telling it, and keeps other hosts' pages", () => {
    const close = vi.fn();
    setMirrorHooks({ close, navigate: vi.fn(), open: () => false });
    upsertMirroredPage(tag("p1"), { kind: "url", url: "http://x/" });
    upsertMirroredPage(tag("p2"), { kind: "url", url: "http://y/" });
    upsertMirroredPage({ hostId: "h2", remoteId: "p1", key: "k" }, { kind: "url", url: "http://z/" });
    dropMirroredPages("h1", new Set(["p2"]));
    expect(getBrowser().pages.map((p) => p.mirror?.remoteId + "@" + p.mirror?.hostId)).toEqual(["p2@h1", "p1@h2"]);
    dropMirroredPages("h1");
    expect(getBrowser().pages.some((p) => p.mirror?.hostId === "h1")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(getBrowser().pages.some((p) => p.mirror?.hostId === "h2")).toBe(true);
  });

  it("sends a new tab to the mirrored PC, and opens it here when no PC takes it", () => {
    const open = vi.fn((url: string) => url.startsWith("http"));
    setMirrorHooks({ close: vi.fn(), navigate: vi.fn(), open });
    expect(openUrlOnMirrorHost("http://localhost:5173/")).toBe(true);
    expect(open).toHaveBeenCalledWith("http://localhost:5173/");
    setMirrorHooks(null);
    expect(openUrlOnMirrorHost("http://localhost:5173/")).toBe(false);
  });

  it("tells the other PC when the user closes or navigates a mirrored page, and does not bring a closed one back", () => {
    const close = vi.fn();
    const navigate = vi.fn();
    setMirrorHooks({ close, navigate, open: () => false });
    const id = upsertMirroredPage(tag("p1"), { kind: "url", url: "http://x/" });
    navigatePage(id, "http://typed/");
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining(tag("p1")), "http://typed/");
    expect(getBrowser().pages[0]).toMatchObject({ requestedUrl: "http://x/" });
    const closed = closePages([id]);
    expect(close).toHaveBeenCalledWith(expect.objectContaining(tag("p1")));
    restorePages(closed!);
    expect(getBrowser().pages.some((p) => p.id === id)).toBe(false);
    const id2 = upsertMirroredPage(tag("p2"), { kind: "url", url: "http://y/" });
    closePage(id2);
    expect(close).toHaveBeenLastCalledWith(expect.objectContaining(tag("p2")));
  });

  it("does not share mirrored pages with the phone", () => {
    const id = upsertMirroredPage(tag("p1"), { kind: "url", url: "http://x/" }, true);
    expect(getBrowser().activeId).toBe(id);
    const snap = browserTabsSnapshot(getBrowser());
    expect(snap.pages).toEqual([]);
    expect(snap.activeId).toBeNull();
  });
});
