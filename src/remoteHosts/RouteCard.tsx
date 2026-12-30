import type { ReactNode } from "react";
import { routeTone, type Route } from "../../shared/route";
import { t, useI18n } from "../i18n";
import type { HostInfo } from "./remoteHosts";
import { lastRoute, pathWords, regionName } from "./routeText";
import "./remote-hosts.css";

function Svg({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

/** Two points joined (direct) or through a third one (relay). */
export function RouteIcon({ route, size = 14 }: { route: Route; size?: number }) {
  return (
    <Svg size={size}>
      {route.kind === "direct" ? (
        <>
          <circle cx="5" cy="12" r="2.4" />
          <circle cx="19" cy="12" r="2.4" />
          <path d="M7.5 12h9" />
        </>
      ) : (
        <>
          <circle cx="4.5" cy="17" r="2.2" />
          <circle cx="19.5" cy="17" r="2.2" />
          <circle cx="12" cy="6.5" r="2.6" />
          <path d="M6 15.3 10.2 8.6M18 15.3 13.8 8.6" />
        </>
      )}
    </Svg>
  );
}

function Node({ label, relay, children }: { label: string; relay?: boolean; children: ReactNode }) {
  return (
    <div className={"route-node" + (relay ? " is-relay" : "")}>
      <span>
        <Svg size={16}>{children}</Svg>
      </span>
      {label}
    </div>
  );
}

const MONITOR = (
  <>
    <rect x="3" y="4.5" width="18" height="12" rx="2" />
    <path d="M9 20h6M12 16.5V20" />
  </>
);

/** How this PC reaches `host`: what the path is, why, and a diagram of it. Nothing while the PC is offline. */
export function RouteCard({ host }: { host: HostInfo }) {
  useI18n();
  const last = lastRoute(host.id, host.route);
  const waiting = host.status === "connecting";
  const route = waiting ? last : host.status === "online" ? host.route : undefined;
  if (!waiting && !route) return null;

  const tone = route && routeTone(route);
  const relayed = route?.kind === "relay";
  const region = route && relayed ? regionName(route.addr) : null;
  const relayName = tone === "own" ? t("remoteHosts.route.node.own") : region ? `iroh ${region}` : "iroh";
  const name = host.hostName;

  let title: string;
  let why: string | null;
  if (waiting) {
    title = t("remoteHosts.route.waiting.title");
    why = route ? t("remoteHosts.route.waiting.last", { path: pathWords(route) }) : null;
  } else {
    title = t(`remoteHosts.route.${tone!}.title`);
    why = route!.offline && tone === "lan" ? t("remoteHosts.route.lan.offline", { name }) : t(`remoteHosts.route.${tone!}.why`);
  }

  const line = <div className={"route-line" + (waiting ? " is-dashed" : "")} />;

  return (
    <div className={"route-card tone-" + (waiting ? "waiting" : tone)}>
      <div className="route-title">{title}</div>
      {why && <div className="route-why">{why}</div>}
      <div className="route-diagram">
        <Node label={t("remoteHosts.thisPc")}>{MONITOR}</Node>
        {line}
        {relayed && (
          <>
            <Node label={relayName} relay>
              <rect x="4" y="4" width="16" height="7" rx="1.8" />
              <rect x="4" y="13" width="16" height="7" rx="1.8" />
              <path d="M8 7.5h.01M8 16.5h.01" />
            </Node>
            {line}
          </>
        )}
        <Node label={name}>{MONITOR}</Node>
      </div>
      {!waiting && route && (
        <dl className="route-facts">
          <dt>{t("remoteHosts.route.latency")}</dt>
          <dd>{Math.round(route.rttMs)} ms</dd>
          <dt>{relayed ? "Relay" : t("remoteHosts.route.address")}</dt>
          <dd>{route.addr}</dd>
          {relayed && (
            <>
              <dt>{t("remoteHosts.route.content")}</dt>
              <dd>{t("remoteHosts.route.encrypted")}</dd>
            </>
          )}
        </dl>
      )}
    </div>
  );
}
