import { useMemo, useState } from "react";
import { useI18n } from "../i18n";
import { baseProfileId } from "../profiles/profiles";
import { ChatConnectorsMenu, type ChatConnectorsMenuProps } from "./ChatConnectorsMenu";
import { activeConnectorCount, brokenConnectors, requestConnectorsView, useConnectors, useFreshConnectors, type ConnectorsViewTarget } from "./connectorsApi";

/** Tells the shell to open Settings on the Connettori page (the page reads the requested tab/folder itself). */
export function openConnectorsSettings(target?: ConnectorsViewTarget): void {
  requestConnectorsView(target ?? null);
  window.dispatchEvent(new Event("flowcode:open-connectors"));
}

/**
 * The "Connettori ›" row of the composer's "+" menu: shows how many connectors are on and
 * opens `ChatConnectorsMenu` in an opaque panel to the side.
 */
export function ChatConnectorsRow({ agent, cwd, profileId, wslDistro = null, onReopen, close }: Omit<ChatConnectorsMenuProps, "onOpenSettings"> & { close: () => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const extra = useMemo(() => (cwd ? [cwd] : []), [cwd]);
  const connectors = useConnectors(extra, wslDistro);
  useFreshConnectors(connectors);
  const { overview } = connectors;
  const n = activeConnectorCount(overview?.entries ?? [], agent, cwd, profileId);
  const broken = brokenConnectors(overview?.entries ?? [], agent, cwd, baseProfileId(profileId) ?? null).length > 0;
  return (
    <div className="chat-attach-subwrap">
      <button type="button" role="menuitem" className={"chat-attach-item" + (open ? " is-open" : "")} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0V8zM12 18v4" />
        </svg>
        <span>{t("connectors.chat.row")}</span>
        <span className="chat-attach-count">
          {broken && <span className="cn-dot" role="img" aria-label={t("connectors.problem.dot")} title={t("connectors.problem.dot")} />}
          {n}
        </span>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 6 6 6-6 6" />
        </svg>
      </button>
      {open && (
        <div className="chat-attach-sub" role="menu">
          <ChatConnectorsMenu
            agent={agent}
            cwd={cwd}
            profileId={profileId}
            wslDistro={wslDistro}
            onReopen={() => {
              close();
              onReopen();
            }}
            onOpenSettings={(target) => {
              close();
              openConnectorsSettings(target);
            }}
          />
        </div>
      )}
    </div>
  );
}
