import { invoke } from "@tauri-apps/api/core";

/** Heartbeat of the invoke path: the backend logs to stall.log when no window
 * pinged for a while although its own threads tick (see stall_watch.rs). */
const PING_MS = 10_000;

export function startDiagPing() {
  const ping = () => void invoke("diag_ping").catch(() => {});
  ping();
  window.setInterval(ping, PING_MS);
}
