import { describe, expect, it, vi } from "vitest";
import { routeInvoke } from "./invokeRouter";
import type { HostLink } from "./hostLink";

function fakeLink() {
  return {
    start: vi.fn(),
    hostInfo: () => ({ id: "container", hostName: "Box", deviceName: "Browser", status: "online", caps: [], link: 1 }),
    cached: () => [{ t: "tabs", tabs: [] }],
    send: vi.fn().mockResolvedValue(undefined),
  } as unknown as HostLink;
}

describe("routeInvoke", () => {
  it("lists the one host and starts the link", async () => {
    const link = fakeLink();
    const hosts = (await routeInvoke(link, "remote_hosts")) as { id: string }[];
    expect(hosts.map((h) => h.id)).toEqual(["container"]);
    expect(link.start).toHaveBeenCalled();
  });

  it("sends and replays the cache", async () => {
    const link = fakeLink();
    await routeInvoke(link, "remote_host_send", { id: "container", msg: { t: "list" } });
    expect(link.send).toHaveBeenCalledWith({ t: "list" });
    expect(await routeInvoke(link, "remote_host_cached", { id: "container" })).toHaveLength(1);
    await expect(routeInvoke(link, "remote_host_send", { id: "other", msg: { t: "list" } })).rejects.toThrow("not connected");
  });

  it("answers known local commands with defaults, fresh each time", async () => {
    const link = fakeLink();
    const a = (await routeInvoke(link, "list_plugins")) as unknown[];
    a.push(1);
    expect(await routeInvoke(link, "list_plugins")).toEqual([]);
    expect(await routeInvoke(link, "dictation_supported")).toBe(false);
  });

  it("rejects unknown commands", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    await expect(routeInvoke(fakeLink(), "pty_spawn", {})).rejects.toThrow("unavailable in web");
    expect(debug).toHaveBeenCalled();
    debug.mockRestore();
  });

  it("stages attachments in memory and uploads them", async () => {
    const link = fakeLink();
    const id = (await routeInvoke(link, "chat_stage_attachment", new Uint8Array([1, 2]))) as string;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: "srv1" }) });
    vi.stubGlobal("fetch", fetchMock);
    const out = await routeInvoke(link, "remote_host_upload", { id: "container", chatId: "c 1", upload: id, name: "a b.png", mime: "image/png" });
    expect(out).toBe("srv1");
    expect(fetchMock.mock.calls[0][0]).toBe("/upload?chat=c%201&name=a%20b.png&mime=image%2Fpng");
    await routeInvoke(link, "chat_unstage_attachment", { upload: id });
    await expect(routeInvoke(link, "remote_host_upload", { id: "container", chatId: "c", upload: id, name: "n", mime: "m" })).rejects.toThrow("gone");
    vi.unstubAllGlobals();
  });
});
