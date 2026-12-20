import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { useExitGhost } from "../hooks/useExitGhost";
import { AuthError, type HostBrief } from "../web/auth/authApi";
import { LoginSplit } from "../web/auth/LoginSplit";
import { connectHost, useHosts } from "./remoteHosts";
import "../dialog/modal.css";

/** What `remote_host_login` rejects with: "invalid", "disabled" or "rate:<secs>". */
export function loginError(reason: unknown): AuthError {
  const text = String((reason as { message?: string })?.message ?? reason ?? "");
  if (text.startsWith("rate")) return new AuthError("rate", 429, Number(text.split(":")[1]) || 30);
  if (text.includes("disabled")) return new AuthError("disabled", 403);
  if (text.includes("invalid")) return new AuthError("invalid", 401);
  return new AuthError("network", 0);
}

/** The desktop app reaches a Docker host that has accounts: its connection answers "login_required". The same split sign-in
 * as the web page opens in a dialog; on success the connection is retried (the host then hands out a device token). */
function LoginDialog({ hostId, name, version, onClose }: { hostId: string; name: string; version?: string; onClose: () => void }) {
  const exitRef = useExitGhost<HTMLDivElement>();
  const brief: HostBrief = { name, shortId: "", version: version ?? "" };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div ref={exitRef} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={name}>
        <LoginSplit
          host={brief}
          variant="dialog"
          onCancel={onClose}
          onSubmit={async (user, password) => {
            try {
              await invoke("remote_host_login", { hostId, name: user, password });
            } catch (e) {
              throw loginError(e);
            }
            onClose();
            await connectHost(hostId);
          }}
        />
      </div>
    </div>,
    document.body,
  );
}

/** Mounted once in the desktop shell: opens the sign-in for the first host that needs one (one at a time, once per refusal). */
export function RemoteLoginHost() {
  const hosts = useHosts();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const needing = hosts.filter((h) => h.status === "offline" && /login_required/.test(h.error ?? ""));

  // A host that signs in (or stops asking) can be asked again later.
  useEffect(() => {
    setDismissed((prev) => {
      const keep = [...prev].filter((id) => needing.some((h) => h.id === id));
      return keep.length === prev.size ? prev : new Set(keep);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needing.map((h) => h.id).join("|")]);

  const host = needing.find((h) => !dismissed.has(h.id));
  if (!host) return null;
  return <LoginDialog hostId={host.id} name={host.hostName} version={host.appVersion} onClose={() => setDismissed((prev) => new Set(prev).add(host.id))} />;
}
