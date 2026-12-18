// Browser replacement for @tauri-apps/api/core (see vite.config.ts, mode "web").
import { hostLink } from "../hostLink";
import { routeInvoke } from "../invokeRouter";

export function invoke<T = unknown>(cmd: string, args?: unknown, options?: unknown): Promise<T> {
  return routeInvoke(hostLink(), cmd, args, options) as Promise<T>;
}

/** Local file paths mean nothing in a browser: handed back as they are. */
export const convertFileSrc = (path: string, _protocol?: string): string => path;

export const isTauri = (): boolean => false;

let callbacks = 0;
export const transformCallback = (_cb?: (response: unknown) => void, _once?: boolean): number => ++callbacks;

/** Streams of the local backend (pty output, update progress) never come: an inert channel. */
export class Channel<T = unknown> {
  id = transformCallback();
  onmessage: (response: T) => void = () => {};
  toJSON(): string {
    return `__CHANNEL__:${this.id}`;
  }
}

export class Resource {
  constructor(readonly rid: number) {}
  async close(): Promise<void> {}
}

export const SERIALIZE_TO_IPC_FN = "__TAURI_TO_IPC_KEY__";
export const addPluginListener = async () => ({ plugin: "", event: "", channelId: 0, unregister: async () => {} });
export const checkPermissions = async () => undefined;
export const requestPermissions = async () => undefined;
