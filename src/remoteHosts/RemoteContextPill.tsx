import { useEffect, useRef, useState } from "react";
import type { ServerMsg } from "../../shared/remote-types";
import { useI18n } from "../i18n";
import { useOutsideClose } from "../hooks/useOutsideClose";
import { useExitGhost } from "../hooks/useExitGhost";
import type { AgentCli } from "../agents/cliInfo";
import { onHostMessages, sendToHost, useHost } from "./remoteHosts";
import { RemoteAgentPanel } from "./RemoteAgentPanel";
import "../agents/agent-pill.css";

const RADIUS = 7.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const POLL_MS = 10_000;
const WARN_AT = 0.75;

/** The context fill of a chat on another PC, read there (`agentinsight`, cap "agentInsight") and polled. */
function useRemoteContextFill(hostId: string, chatId: string, enabled: boolean): number | null {
  const [percent, setPercent] = useState<number | null>(null);
  useEffect(() => {
    setPercent(null);
    if (!enabled) return;
    const ask = () => void sendToHost(hostId, { t: "agentinsight", chatId });
    ask();
    const timer = setInterval(() => document.visibilityState === "visible" && ask(), POLL_MS);
    const stop = onHostMessages(hostId, (msgs: ServerMsg[]) => {
      for (const m of msgs) {
        if (m.t !== "agentinsight" || m.key !== chatId) continue;
        const c = m.context;
        setPercent(c && c.window > 0 ? Math.min(1, c.used / c.window) : null);
      }
    });
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [hostId, chatId, enabled]);
  return percent;
}

/** The header's context pill for a chat running on another PC: the same ring and percentage as a local chat's, opening
 * that PC's agent panel (context, usage, tools) as a popover. */
export function RemoteContextPill({ hostId, chatId, cli, profile, label, busy }: { hostId: string; chatId: string; cli: AgentCli; profile?: string; label: string; busy: boolean }) {
  const { t } = useI18n();
  const host = useHost(hostId);
  const enabled = !!host?.caps.includes("agentInsight") && host.status === "online";
  const percent = useRemoteContextFill(hostId, chatId, enabled);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popRef = useExitGhost<HTMLDivElement>();
  useOutsideClose(open, [anchorRef], () => setOpen(false), { escape: true });
  if (!host?.caps.includes("agentInsight")) return null;
  const warn = percent !== null && percent >= WARN_AT;

  return (
    <div className="agent-pill-anchor" ref={anchorRef}>
      <button
        type="button"
        className={"agent-pill" + (warn ? " is-warn" : "") + (open ? " is-open" : "")}
        title={t("agentPanel.pill.title")}
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <svg className="agent-pill-ring" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <circle className="agent-pill-track" cx="8" cy="8" r={RADIUS} fill="none" strokeWidth="2.4" />
          <circle
            className="agent-pill-progress"
            cx="8"
            cy="8"
            r={RADIUS}
            fill="none"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeDasharray={`${CIRCUMFERENCE * (percent ?? 0)} ${CIRCUMFERENCE}`}
            transform="rotate(-90 8 8)"
          />
        </svg>
        <span>{percent === null ? "—" : `${Math.round(percent * 100)}%`}</span>
      </button>
      {open && (
        <div ref={popRef} className="agent-pop" role="dialog" aria-label={t("agentPanel.pill.title")}>
          <RemoteAgentPanel hostId={hostId} target={{ chatId, cli, profile, busy, label }} />
        </div>
      )}
    </div>
  );
}
