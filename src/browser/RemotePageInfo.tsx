// A page of another PC in the Browser panel: the chip naming that PC in the address bar, and the popover saying how the
// page gets here and which address works where.
import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { useI18n } from "../i18n";
import { MonitorIcon, statusLabel } from "../remoteHosts/HostSelector";
import { useHost } from "../remoteHosts/remoteHosts";
import { nativeView } from "./nativeView";
import type { RemotePage } from "./remotePages";

const statusClass = (status: string | undefined) => (status === "online" ? "" : status === "connecting" ? " is-wait" : " is-bad");

export function RemoteChip({ remote, open, buttonRef, onToggle }: { remote: RemotePage; open: boolean; buttonRef: RefObject<HTMLButtonElement | null>; onToggle: () => void }) {
  const { t } = useI18n();
  const host = useHost(remote.hostId);
  const label = t("browser.remote.chip", { host: host?.hostName ?? "" });
  return (
    <button ref={buttonRef} type="button" className={"browser-remote-chip" + statusClass(host?.status) + (open ? " is-open" : "")} onClick={onToggle} title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={open}>
      <MonitorIcon size={13} />
      <span>{host?.hostName}</span>
    </button>
  );
}

function Node({ title, sub, tone = "" }: { title: string; sub: string; tone?: string }) {
  return (
    <span className={"browser-route-node" + tone}>
      <b>{title}</b>
      <small>{sub}</small>
    </span>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <span>{label}</span>
      <code title={value}>{value.replace(/^https?:\/\//i, "").replace(/\/$/, "")}</code>
      <button type="button" className="browser-remote-copy" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true), () => {})}>
        {t(copied ? "common.copied" : "browser.page.copy")}
      </button>
    </>
  );
}

export function RemotePopover({ remote, url, popRef }: { remote: RemotePage; /** The page's address on this PC. */ url: string; popRef: RefObject<HTMLDivElement | null> }): ReactNode {
  const { t } = useI18n();
  const host = useHost(remote.hostId);
  const name = host?.hostName ?? "";
  const online = host?.status === "online";
  // The usual case: the tunnel got the server's own port number, one address works everywhere.
  const same = remote.port === remote.local;
  // Whether the server answers on that PC (null: not known yet, or a file, which has none).
  const [up, setUp] = useState<boolean | null>(null);
  useEffect(() => {
    setUp(null);
    if (!online || remote.port === null) return;
    let stale = false;
    nativeView.probeLocal(url).then((v) => !stale && setUp(v), () => {});
    return () => {
      stale = true;
    };
    // The page moving inside the same server asks nothing new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, remote.hostId, remote.port, remote.local]);
  return (
    <div ref={popRef} className="browser-tabs-pop browser-remote-pop" role="dialog" aria-label={t("browser.remote.title", { host: name })}>
      <b>{t("browser.remote.title", { host: name })}</b>
      <p>{t("browser.remote.how")}</p>
      <div className="browser-route">
        <Node title={t("remoteHosts.thisPc")} sub={`:${remote.local}`} />
        <i className={"browser-route-wire" + statusClass(host?.status)} />
        <Node title={name} sub={host ? statusLabel(host) : ""} tone={statusClass(host?.status)} />
        {remote.port !== null && (
          <>
            <i className={"browser-route-wire" + (!online ? " is-dim" : up === false ? " is-bad" : "")} />
            <Node title={`:${remote.port}`} sub={!online || up === null ? "…" : t(up ? "browser.tabs.serverAlive" : "browser.tabs.serverDown")} tone={!online ? " is-dim" : up === false ? " is-bad" : ""} />
          </>
        )}
      </div>
      <div className="browser-remote-addresses">
        {same ? (
          <CopyRow label={t("browser.remote.onBoth")} value={url} />
        ) : (
          <>
            {remote.port !== null && <CopyRow label={t("browser.remote.onHost", { host: name })} value={remote.address} />}
            <CopyRow label={t("browser.remote.onThisPc")} value={url} />
          </>
        )}
      </div>
      <p>{t(same ? "browser.remote.noteSame" : "browser.remote.note", { host: name })}</p>
    </div>
  );
}
