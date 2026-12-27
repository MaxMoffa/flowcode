// The phone's tunnels to the desktop's ports, as far as this browser knows them.
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** A tunnel closes after 10 idle minutes: asking again restarts that clock. */
const KEEPALIVE_MS = 4 * 60_000;

/**
 * `ports` maps a desktop port to the phone's. With the native view (`native`), known tunnels are
 * kept alive, and while a port page is up (`onPort`) the other running servers get one too, so the
 * page can call its backend.
 */
export function useTunnels(native: boolean, onPort: boolean, servers: number[]) {
  const [ports, setPorts] = useState<ReadonlyMap<number, number>>(() => new Map());
  const known = useRef(ports);
  known.current = ports;
  const record = useCallback((port: number, local: number) => setPorts((m) => (m.get(port) === local ? m : new Map(m).set(port, local))), []);
  const ask = useCallback((port: number) => void invoke<number>("preview_tunnel", { port, force: false }).then((local) => record(port, local), () => undefined), [record]);

  const list = servers.join();
  useEffect(() => {
    if (!native || !onPort) return;
    for (const port of list ? list.split(",").map(Number) : []) if (!known.current.has(port)) ask(port);
  }, [native, onPort, list, ask]);

  useEffect(() => {
    if (!native) return;
    const keep = () => {
      if (!document.hidden) for (const port of known.current.keys()) ask(port);
    };
    const id = window.setInterval(keep, KEEPALIVE_MS);
    document.addEventListener("visibilitychange", keep);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", keep);
    };
  }, [native, ask]);

  return { ports, record };
}
