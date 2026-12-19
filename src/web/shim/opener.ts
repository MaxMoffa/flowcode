// Browser replacement for @tauri-apps/plugin-opener.
import { openExternal } from "../openExternal";
export async function openUrl(url: string | URL, _openWith?: string): Promise<void> {
  openExternal(String(url));
}

/** Nothing on this machine to open or reveal: the files live in the container. */
export async function openPath(_path: string, _openWith?: string): Promise<void> {}
export async function revealItemInDir(_path: string | string[]): Promise<void> {}
