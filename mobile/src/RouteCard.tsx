// The connection path: the card with its diagram, and the icon used with the short label.
import { useEffect, useState, type ReactNode } from "react";
import { routeTone, type Route } from "../../shared/route";
import "./route.css";
import { t } from "./i18n";
import { MonitorIcon, Svg } from "./icons";
import { ownRelay } from "./remote";
import { relayNodeName, routeShortLabel, routeTitle, routeWhy } from "./routeText";

export function RouteIcon({ route, size = 16 }: { route: Route; size?: number }) {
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

/** Icon, short label and latency of a relayed path, under the computer's name. */
export function RouteLine({ route }: { route: Route }) {
  return (
    <small className={"rt-line rt-" + routeTone(route)}>
      <RouteIcon route={route} size={14} />
      {routeShortLabel(route)} · {route.rttMs} ms
    </small>
  );
}

/** The computer's self-hosted relay (null: the public ones), asked again when the path changes; undefined until answered. */
export function useOwnRelay(route: Route | null): string | null | undefined {
  const [host, setHost] = useState<string | null>();
  const key = route && `${route.relay ?? ""} ${route.kind === "relay" ? route.addr : ""}`;
  useEffect(() => {
    if (key === null) return setHost(undefined);
    let live = true;
    void ownRelay().then((h) => live && setHost(h));
    return () => {
      live = false;
    };
  }, [key]);
  return host;
}

function Node({ label, relay, children }: { label: string; relay?: boolean; children: ReactNode }) {
  return (
    <div className={"rt-node" + (relay ? " is-relay" : "")}>
      <span>{children}</span>
      {label}
    </div>
  );
}

export function RouteCard({ route, computer }: { route: Route; computer: string }) {
  const own = useOwnRelay(route);
  const relayed = route.kind === "relay";
  return (
    <div className={"rt-card rt-" + routeTone(route)}>
      <b>{routeTitle(route)}</b>
      <p>{routeWhy(route, computer, own ?? null)}</p>
      <div className="rt-dia">
        <Node label={t("routePhone")}>
          <Svg size={16}>
            <rect x="7" y="3" width="10" height="18" rx="2.2" />
            <path d="M11 18h2" />
          </Svg>
        </Node>
        <i />
        {relayed && (
          <>
            <Node label={relayNodeName(route)} relay>
              <Svg size={16}>
                <rect x="4" y="4" width="16" height="7" rx="1.8" />
                <rect x="4" y="13" width="16" height="7" rx="1.8" />
                <path d="M8 7.5h.01M8 16.5h.01" />
              </Svg>
            </Node>
            <i />
          </>
        )}
        <Node label={computer}>
          <MonitorIcon />
        </Node>
      </div>
      <dl>
        <dt>{t("routeLatency")}</dt>
        <dd>{route.rttMs} ms</dd>
        <dt>{t(relayed ? "routeRelayHost" : "routeAddress")}</dt>
        <dd>{route.addr}</dd>
        {relayed && (
          <>
            <dt>{t("routeContent")}</dt>
            <dd>{t("routeEncrypted")}</dd>
          </>
        )}
      </dl>
    </div>
  );
}
