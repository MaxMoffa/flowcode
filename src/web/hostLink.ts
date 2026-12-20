// The browser's end of the Docker host's WebSocket (`/ws`): the web counterpart of
// src-tauri/src/remote_client (host.rs + mod.rs). It keeps one link to the
// container alive, turns its frames into the `remote-host://state|msgs` events
// the desktop UI already listens to, and holds the cache `remote_host_cached` reads.
import type { ClientMsg, ServerMsg } from "../../shared/remote-types";
import type { HostInfo } from "../remoteHosts/remoteHosts";
import { serviceWsUrl } from "./baseUrl";
import { WEB_HOST_ID } from "./isWeb";
import { emit } from "./shim/event";

/** The wire accepts a few messages the shared ClientMsg type leaves to the Rust client. */
type WireMsg = ClientMsg | { t: "hello"; caps: string[] };

/** What the other side accepts in one `input` (flowcode_remote_proto::MAX_INPUT_BYTES). */
export const MAX_INPUT_BYTES = 64 * 1024;
/** Frames delivered to the UI per `remote-host://msgs` event (host.rs EMIT_BATCH). */
export const EMIT_BATCH = 64;
export const PING_EVERY_MS = 20_000;
export const DEAD_AFTER_MS = 60_000;
const WATCHDOG_MS = 5_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const MAX_QUEUED = 256;
/** A socket that has not delivered `ready` this long is given up and redialled. */
export const CONNECT_TIMEOUT_MS = 15_000;
/** A message queued while connecting; `done` settles the caller's promise once it is written (or dropped). */
type Queued = { msg: WireMsg; done?: { ok: () => void; err: (reason: string) => void } };
/** On resume (tab visible again, network back) a link silent this long is assumed dead. */
const STALE_ON_RESUME_MS = 25_000;
/** Only the "resized" cap: the web link is uncompressed. */
const CAPS = ["resized"];

/** The messages `remote_host_cached` replays: the latest of each of these kinds (cache_kind in remote_client/mod.rs). */
const CACHED_KINDS = new Set(["tabs", "chats", "settings", "browsertabs", "actions", "profiles", "usage", "views"]);

/** A big paste goes out as several `input`s, none over `MAX_INPUT_BYTES` of UTF-8, cut between characters. */
export function splitInput(msg: WireMsg, max = MAX_INPUT_BYTES): WireMsg[] {
  if (msg.t !== "input") return [msg];
  const { ptyId, data } = msg;
  const size = (cp: number) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);
  let total = 0;
  for (const ch of data) total += size(ch.codePointAt(0)!);
  if (total <= max) return [msg];
  const parts: WireMsg[] = [];
  let start = 0;
  let bytes = 0;
  let i = 0;
  for (const ch of data) {
    const n = size(ch.codePointAt(0)!);
    if (bytes + n > max) {
      parts.push({ t: "input", ptyId, data: data.slice(start, i) });
      start = i;
      bytes = 0;
    }
    bytes += n;
    i += ch.length;
  }
  if (start < data.length) parts.push({ t: "input", ptyId, data: data.slice(start) });
  return parts;
}

/** The slice of the browser WebSocket the link uses (a fake one stands in for it in tests). */
export interface SocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface HostLinkOptions {
  url: () => string;
  makeSocket?: (url: string) => SocketLike;
  emit: (event: string, payload: unknown) => void;
  now?: () => number;
}

const OPEN = 1;

export class HostLink {
  private info: HostInfo = { id: WEB_HOST_ID, hostName: "Docker", deviceName: "Browser", status: "offline", caps: [], link: 0 };
  private socket: SocketLike | null = null;
  private started = false;
  private backoff = BACKOFF_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAtMs = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastRx = 0;
  private inbound: ServerMsg[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Queued[] = [];
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private cache = new Map<string, ServerMsg>();
  private now: () => number;

  constructor(private opts: HostLinkOptions) {
    this.now = opts.now ?? Date.now;
  }

  hostInfo(): HostInfo {
    return { ...this.info, caps: [...this.info.caps] };
  }

  /** When the next redial happens (epoch ms), for the "retrying in N s" countdown; 0 while connected or connecting. */
  retryAt(): number {
    return this.info.status === "offline" ? this.retryAtMs : 0;
  }

  cached(): ServerMsg[] {
    return [...this.cache.values()];
  }

  /** Starts (idempotent) the connect/reconnect loop. */
  start() {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  /** Retries right away (the tab came back, the network is up), or drops a link that went quiet while hidden. */
  resume() {
    if (!this.started) return;
    if (this.socket && this.info.status === "online" && this.now() - this.lastRx > STALE_ON_RESUME_MS) {
      this.lose("connection lost");
      return;
    }
    if (!this.socket) {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.backoff = BACKOFF_MIN_MS;
      this.connect();
    }
  }

  /** Resolves when the message is sent (one queued while connecting: when the link is up and it left); rejects "not connected" / "busy" / a refusal, like `remote_host_send`. */
  send(msg: WireMsg): Promise<void> {
    if ((msg.t as string) === "pair" || (msg.t as string) === "auth") return Promise.reject(new Error("handshake messages cannot be sent"));
    if (this.info.status === "online" && this.socket?.readyState === OPEN) {
      for (const part of splitInput(msg)) this.write(part);
      return Promise.resolve();
    }
    if (this.info.status === "connecting") {
      const parts = splitInput(msg);
      if (this.queue.length + parts.length > MAX_QUEUED) return Promise.reject("busy");
      return new Promise<void>((ok, err) => {
        // Only the last part carries the promise: they leave together, or are dropped together.
        this.queue.push(...parts.map((m, i): Queued => (i === parts.length - 1 ? { msg: m, done: { ok, err } } : { msg: m })));
      });
    }
    return Promise.reject("not connected");
  }

  private setStatus(status: HostInfo["status"], error?: string) {
    this.info = { ...this.info, status, error };
    this.publish();
  }

  private publish() {
    this.opts.emit("remote-host://state", this.hostInfo());
  }

  private connect() {
    this.retryTimer = null;
    this.setStatus("connecting");
    let socket: SocketLike;
    try {
      socket = (this.opts.makeSocket ?? ((u) => new WebSocket(u) as unknown as SocketLike))(this.opts.url());
    } catch (e) {
      this.fail(String(e));
      return;
    }
    this.socket = socket;
    this.lastRx = this.now();
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.socket === socket && this.info.status === "connecting") this.lose("connect timed out");
    }, CONNECT_TIMEOUT_MS);
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      this.onFrame(ev.data);
    };
    socket.onclose = () => {
      if (this.socket === socket) this.lose("connection closed");
    };
    socket.onerror = () => {
      // `close` follows; nothing more to learn here.
    };
  }

  private onFrame(data: unknown) {
    this.lastRx = this.now();
    if (typeof data !== "string") return;
    let msg: ServerMsg;
    try {
      msg = JSON.parse(data) as ServerMsg;
    } catch {
      return;
    }
    if (msg.t === "ready") {
      this.onReady(msg);
      return;
    }
    // Pongs only prove the link is alive.
    if (msg.t === "pong") return;
    if (CACHED_KINDS.has(msg.t)) this.cache.set(msg.t, msg);
    this.inbound.push(msg);
    if (msg.t === "error" && msg.fatal) {
      this.flush();
      this.lose(msg.message);
      return;
    }
    if (this.inbound.length >= EMIT_BATCH) this.flush();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 0);
  }

  private onReady(msg: Extract<ServerMsg, { t: "ready" }>) {
    this.backoff = BACKOFF_MIN_MS;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.info = {
      ...this.info,
      hostName: msg.hostName || this.info.hostName,
      deviceName: msg.deviceName || this.info.deviceName,
      appVersion: msg.appVersion,
      caps: msg.caps ?? [],
      user: msg.user,
      status: "online",
      error: undefined,
      link: this.info.link + 1,
    };
    this.startTimers();
    // Like host.rs: the hello (what this client understands) first, then the list that asks for tabs and chats.
    this.write({ t: "hello", caps: CAPS });
    this.write({ t: "list" });
    const queued = this.queue;
    this.queue = [];
    for (const q of queued) {
      this.write(q.msg);
      q.done?.ok();
    }
    this.publish();
  }

  private write(msg: WireMsg) {
    try {
      this.socket?.send(JSON.stringify(msg));
    } catch {
      // The close handler takes care of a broken socket.
    }
  }

  /** Hands the frames waiting to the UI, at most `EMIT_BATCH` per event. */
  private flush() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const all = this.inbound;
    this.inbound = [];
    for (let i = 0; i < all.length; i += EMIT_BATCH) {
      this.opts.emit("remote-host://msgs", { hostId: this.info.id, msgs: all.slice(i, i + EMIT_BATCH) });
    }
  }

  private startTimers() {
    this.stopTimers();
    this.pingTimer = setInterval(() => this.write({ t: "ping" }), PING_EVERY_MS);
    this.watchdog = setInterval(() => {
      if (this.now() - this.lastRx > DEAD_AFTER_MS) this.lose("connection timed out");
    }, WATCHDOG_MS);
  }

  private stopTimers() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.pingTimer = this.watchdog = null;
  }

  /** The link ended (closed, timed out, fatal error): offline with the reason, then redial with backoff. */
  private lose(reason: string) {
    const socket = this.socket;
    this.socket = null;
    this.stopTimers();
    if (socket) {
      socket.onmessage = socket.onclose = socket.onerror = socket.onopen = null;
      try {
        socket.close();
      } catch {
        // already gone
      }
    }
    this.flush();
    this.fail(reason);
  }

  private fail(reason: string) {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    // What waited for the link is dropped, and its senders are told (not "sent").
    const dropped = this.queue;
    this.queue = [];
    for (const q of dropped) q.done?.err("not connected");
    this.setStatus("offline", reason);
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryAtMs = this.now() + wait;
    this.retryTimer = setTimeout(() => this.connect(), wait);
  }
}

let link: HostLink | null = null;

/** The page's one link (created on first use). */
export function hostLink(): HostLink {
  if (link) return link;
  const created = new HostLink({
    url: () => serviceWsUrl("ws"),
    emit: (event, payload) => void emit(event, payload),
  });
  link = created;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") created.resume();
  });
  window.addEventListener("online", () => created.resume());
  return created;
}
