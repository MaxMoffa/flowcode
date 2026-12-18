import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMIT_BATCH, HostLink, splitInput, type SocketLike } from "./hostLink";

class FakeSocket implements SocketLike {
  readyState = 1;
  onopen: SocketLike["onopen"] = null;
  onmessage: SocketLike["onmessage"] = null;
  onclose: SocketLike["onclose"] = null;
  onerror: SocketLike["onerror"] = null;
  sent: any[] = [];
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.readyState = 3;
  }
  recv(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const events: { event: string; payload: any }[] = [];
  const link = new HostLink({
    url: () => "ws://x/ws",
    makeSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    emit: (event, payload) => events.push({ event, payload }),
  });
  const ready = () => sockets[sockets.length - 1].recv({ t: "ready", deviceName: "Browser", hostName: "Box", appVersion: "1.2.3", caps: ["chatAttach"] });
  return { link, sockets, events, ready };
}

const dataOf = (parts: unknown[]) => parts.map((p) => (p as { data: string }).data);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("splitInput", () => {
  it("leaves small input alone", () => {
    expect(splitInput({ t: "input", ptyId: "p", data: "hi" })).toHaveLength(1);
  });
  it("cuts on UTF-8 byte limits at character boundaries", () => {
    const data = "€€€€€"; // 3 bytes each
    const parts = splitInput({ t: "input", ptyId: "p", data }, 7);
    expect(dataOf(parts)).toEqual(["€€", "€€", "€"]);
  });
  it("keeps surrogate pairs together", () => {
    const e = "\u{1F600}"; // 4 bytes
    const parts = splitInput({ t: "input", ptyId: "p", data: e + e + e }, 8);
    expect(dataOf(parts)).toEqual([e + e, e]);
  });
  it("passes other messages through", () => {
    expect(splitInput({ t: "list" })).toEqual([{ t: "list" }]);
  });
});

describe("HostLink", () => {
  it("goes connecting -> online on ready, sends hello then list, counts links", () => {
    const { link, sockets, events, ready } = setup();
    link.start();
    expect(link.hostInfo().status).toBe("connecting");
    ready();
    expect(link.hostInfo()).toMatchObject({ status: "online", hostName: "Box", appVersion: "1.2.3", link: 1, caps: ["chatAttach"] });
    expect(sockets[0].sent).toEqual([{ t: "hello", caps: ["resized"] }, { t: "list" }]);
    expect(events.filter((e) => e.event === "remote-host://state").map((e) => e.payload.status)).toEqual(["connecting", "online"]);
  });

  it("batches frames (max 64), drops pong, and caches before emitting", () => {
    const { link, sockets, events, ready } = setup();
    link.start();
    ready();
    const s = sockets[0];
    s.recv({ t: "pong" });
    for (let i = 0; i < 70; i++) s.recv({ t: "output", ptyId: "p", data: String(i) });
    s.recv({ t: "tabs", tabs: [] });
    const first = events.filter((e) => e.event === "remote-host://msgs");
    expect(first).toHaveLength(1);
    expect(first[0].payload.msgs).toHaveLength(EMIT_BATCH);
    vi.runOnlyPendingTimers();
    const all = events.filter((e) => e.event === "remote-host://msgs");
    expect(all).toHaveLength(2);
    expect(all[1].payload.msgs).toHaveLength(7);
    expect(all.flatMap((e) => e.payload.msgs).some((m: { t: string }) => m.t === "pong")).toBe(false);
    expect(link.cached().map((m) => m.t)).toEqual(["tabs"]);
  });

  it("caches only the latest of each kind", () => {
    const { link, sockets, ready } = setup();
    link.start();
    ready();
    sockets[0].recv({ t: "chats", chats: [] });
    sockets[0].recv({ t: "chats", chats: [{ chatId: "a" }] });
    sockets[0].recv({ t: "output", ptyId: "p", data: "x" });
    const cached = link.cached();
    expect(cached).toHaveLength(1);
    expect((cached[0] as { chats: unknown[] }).chats).toHaveLength(1);
  });

  it("refuses handshake messages and queues while connecting", async () => {
    const { link, sockets, ready } = setup();
    await expect(link.send({ t: "list" })).rejects.toBe("not connected");
    link.start();
    await expect(link.send({ t: "pair" } as never)).rejects.toThrow("handshake");
    const sent = link.send({ t: "newtab" });
    ready();
    await sent;
    expect(sockets[0].sent[2]).toEqual({ t: "newtab" });
  });

  it("rejects a queued message when the link drops before it is up", async () => {
    const { link, sockets } = setup();
    link.start();
    const sent = link.send({ t: "newtab" });
    sockets[0].onclose?.({});
    await expect(sent).rejects.toBe("not connected");
  });

  it("gives up a socket that never becomes ready", () => {
    const { link, sockets } = setup();
    link.start();
    vi.advanceTimersByTime(15_000);
    expect(link.hostInfo().status).toBe("offline");
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
  });

  it("rejects busy past the queue cap", async () => {
    const { link } = setup();
    link.start();
    const queued = [];
    for (let i = 0; i < 256; i++) queued.push(link.send({ t: "list" }));
    await expect(link.send({ t: "list" })).rejects.toBe("busy");
    link.resume();
    queued.forEach((q) => q.catch(() => {}));
  });

  it("goes offline on close and redials with backoff, resetting after ready", () => {
    const { link, sockets, ready } = setup();
    link.start();
    ready();
    sockets[0].onclose?.({});
    expect(link.hostInfo().status).toBe("offline");
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);
    expect(link.hostInfo().status).toBe("connecting");
    sockets[1].onclose?.({});
    vi.advanceTimersByTime(1999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    ready();
    expect(link.hostInfo().link).toBe(2);
    sockets[2].onclose?.({});
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(4);
  });

  it("treats a fatal error as the end of the link and shows the reason", () => {
    const { link, sockets, events, ready } = setup();
    link.start();
    ready();
    sockets[0].recv({ t: "error", message: "nope", fatal: true });
    expect(link.hostInfo()).toMatchObject({ status: "offline", error: "nope" });
    expect(events.some((e) => e.event === "remote-host://msgs")).toBe(true);
  });

  it("pings every 20 s and gives up after 60 s of silence", () => {
    const { link, sockets, ready } = setup();
    link.start();
    ready();
    vi.advanceTimersByTime(20_000);
    expect(sockets[0].sent.filter((m) => m.t === "ping")).toHaveLength(1);
    vi.advanceTimersByTime(45_000);
    expect(link.hostInfo().status).toBe("offline");
  });

  it("resume retries immediately", () => {
    const { link, sockets } = setup();
    link.start();
    sockets[0].onclose?.({});
    vi.advanceTimersByTime(100);
    link.resume();
    expect(sockets).toHaveLength(2);
  });

  it("splits big input when sending", async () => {
    const { link, sockets, ready } = setup();
    link.start();
    ready();
    await link.send({ t: "input", ptyId: "p", data: "a".repeat(64 * 1024 + 5) });
    const inputs = sockets[0].sent.filter((m) => m.t === "input") as { data: string }[];
    expect(inputs.map((i) => i.data.length)).toEqual([64 * 1024, 5]);
  });
});
