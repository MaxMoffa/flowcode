import { invoke } from "@tauri-apps/api/core";
import { remoteFsBackend } from "../remoteHosts/remoteFs";
import { isWeb, WEB_HOST_ID } from "../web/isWeb";

/** Whether `path` is a folder on the machine the terminals run on. The browser build asks the host over its fs protocol (listing the path: a file or a missing path fails); the app asks its own backend. */
export async function isDirectory(path: string): Promise<boolean> {
  if (!isWeb) return invoke<boolean>("is_directory", { path });
  try {
    await remoteFsBackend(WEB_HOST_ID).readDir(path, true);
    return true;
  } catch {
    return false;
  }
}
