import { useEffect, useRef, useState } from "react";
import { useHost } from "../../remoteHosts/remoteHosts";
import { hostLink } from "../hostLink";
import { WEB_HOST_ID } from "../isWeb";
import { fetchMe } from "./authApi";
import { ConnectingCard, ExpiredCard, UnreachableCard } from "./ConnectionStates";

type Reason = "none" | "unreachable" | "expired";

/** Covers the app while the link to the server is down: "connecting" the first time, "unreachable" (with the retry
 * countdown and "retry now") when it drops, "session expired" when the server no longer knows the cookie. The tabs
 * live on the server, so none of this loses work. */
export function ConnectionOverlay() {
  const host = useHost(WEB_HOST_ID);
  const status = host?.status ?? "connecting";
  const everOnline = useRef(false);
  const [reason, setReason] = useState<Reason>("none");
  const [retryAt, setRetryAt] = useState(0);
  if (status === "online") everOnline.current = true;

  // Offline: is it the network, or the session? Ask the server directly (the socket only says "closed").
  useEffect(() => {
    if (status === "online") {
      setReason("none");
      return;
    }
    if (status !== "offline") return;
    let live = true;
    const probe = async () => {
      const me = await fetchMe();
      if (!live) return;
      setRetryAt(hostLink().retryAt() || Date.now() + 4000);
      setReason(me.kind === "unreachable" ? "unreachable" : me.kind === "anon" ? "expired" : "none");
    };
    void probe();
    const id = setInterval(() => void probe(), 5000);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [status]);

  if (status === "online") return null;
  if (status === "connecting") return everOnline.current ? null : <ConnectingCard cover />;
  if (reason === "expired") return <ExpiredCard cover onSignIn={() => window.location.reload()} />;
  if (reason === "unreachable") return <UnreachableCard cover retryAt={retryAt} onRetry={() => hostLink().resume()} />;
  // Offline but the server answers: the redial is under way.
  return everOnline.current ? null : <ConnectingCard cover />;
}
