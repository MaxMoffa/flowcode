import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (_cmd: string, _args?: unknown) => 41000);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string, args?: unknown) => invoke(cmd, args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

import { closePage, getBrowser, openUrlInPreview } from "../browser/browserStore";
import { remotePageOf } from "../browser/remotePages";
import { refreshTunnels, tunnelUrl } from "./remoteTunnel";

const HOUR = 60 * 60_000;

describe("addresses of another PC's servers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invoke.mockClear();
  });
  afterEach(() => {
    // Everything unused is forgotten, so the tests don't share tunnels.
    vi.setSystemTime(Date.now() + 2 * HOUR);
    refreshTunnels();
    vi.useRealTimers();
  });

  it("keeps the names that reach the tunnel here too, and replaces the others", async () => {
    expect(await tunnelUrl("h", "http://127.0.0.1:3000/a")).toBe("http://127.0.0.1:41000/a");
    expect(await tunnelUrl("h", "http://shop.localhost:3000/a")).toBe("http://shop.localhost:41000/a");
    expect(await tunnelUrl("h", "http://0.0.0.0:3000/a")).toBe("http://localhost:41000/a");
    expect(await tunnelUrl("h", "http://[::1]:3000/a")).toBe("http://localhost:41000/a");
  });

  it("knows the address it stands for, subdomain included", async () => {
    await tunnelUrl("h", "http://shop.localhost:3000/");
    expect(remotePageOf("http://admin.localhost:41000/x")).toEqual({ hostId: "h", local: 41000, port: 3000, address: "http://admin.localhost:3000/x" });
  });

  it("moves the open pages when the tunnel comes back on another port", async () => {
    const id = openUrlInPreview(await tunnelUrl("h", "http://localhost:3000/a"));
    invoke.mockResolvedValueOnce(42000);
    refreshTunnels("h");
    await vi.advanceTimersByTimeAsync(0);
    expect(getBrowser().pages.find((p) => p.id === id)).toMatchObject({ requestedUrl: "http://localhost:42000/a" });
    expect(remotePageOf("http://localhost:41000/a")).toBeNull();
    expect(remotePageOf("http://localhost:42000/a")?.address).toBe("http://localhost:3000/a");
    closePage(id);
  });

  it("keeps a tunnel alive as long as a page shows it, and forgets it an hour after", async () => {
    const id = openUrlInPreview(await tunnelUrl("h", "http://localhost:3000/"));
    vi.setSystemTime(Date.now() + 3 * HOUR);
    invoke.mockClear();
    refreshTunnels("h");
    expect(invoke).toHaveBeenCalledWith("remote_host_tunnel", { id: "h", port: 3000 });
    closePage(id);
    vi.setSystemTime(Date.now() + 2 * HOUR);
    invoke.mockClear();
    refreshTunnels("h");
    expect(invoke).not.toHaveBeenCalled();
  });
});
