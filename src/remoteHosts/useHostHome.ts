import { useEffect, useState } from "react";
import { useAuthUser } from "../web/auth/authStore";
import { hostRequest } from "./hostRequest";
import { useHost } from "./remoteHosts";

/** The folder everything is relative to: the signed-in user's home on the web, the host's first root otherwise. */
export function useHostHome(hostId: string, enabled = true): string | null {
  const authUser = useAuthUser();
  const host = useHost(hostId);
  const user = authUser ?? host?.user ?? null;
  const [home, setHome] = useState<string | null>(null);
  const online = host?.status === "online";
  useEffect(() => {
    if (!enabled || user?.home || !online) return;
    let live = true;
    hostRequest(hostId, "fs", (requestId) => ({ t: "fs", requestId, request: { op: "roots" } }), 15_000).then(
      (m) => live && m.response?.kind === "roots" && setHome(m.response.roots[0]?.path ?? null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hostId, enabled, online, user?.home]);
  return user?.home ?? home;
}
