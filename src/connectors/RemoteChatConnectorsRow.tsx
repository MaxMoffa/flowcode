import { useState } from "react";
import type { ChatConnector } from "../../shared/remote-types";
import { useI18n } from "../i18n";
import { shortFile } from "./connectorsApi";
import { ConnLogo, ConnSwitch } from "./connectorsUi";
import { useRemoteChatConnectors } from "./useRemoteChatConnectors";

export interface RemoteChatConnectorsRowProps {
  hostId: string;
  chatId: string;
  /** Reopens the chat on the remote PC so its agent re-reads the connectors. */
  reopen: () => void;
  close: () => void;
}

/**
 * The "Connettori ›" row of the "+" menu for a chat running on another PC: lists and switches the connectors
 * the agent on that PC has (no add/settings actions: those edit that PC's files).
 */
export function RemoteChatConnectorsRow({ hostId, chatId, reopen, close }: RemoteChatConnectorsRowProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { connectors, toggle, changed, resetChanged } = useRemoteChatConnectors(hostId, chatId, true);
  const list = connectors ?? [];
  const n = list.filter((c) => c.on).length;

  const scopeLabel = (c: ChatConnector) => (c.scope === "user" ? t("connectors.group.allProjects") : c.scope === "project" ? t("connectors.group.thisShared") : t("connectors.group.thisMine"));
  const row = (c: ChatConnector) => (
    <div key={c.id} className="cn-mrow">
      <ConnLogo name={c.name} size={26} />
      <span className="cn-mrow-text">
        <b>{c.name}</b>
        {c.needsLogin ? <small className="cn-warn">{t("connectors.needsLogin")}</small> : <small>{[scopeLabel(c), c.file ? shortFile(c.file) : ""].filter(Boolean).join(" · ")}</small>}
      </span>
      {!c.needsLogin && <ConnSwitch on={c.on} label={c.name} onChange={(next) => toggle(c.id, next)} />}
    </div>
  );

  return (
    <div className="chat-attach-subwrap">
      <button type="button" role="menuitem" className={"chat-attach-item" + (open ? " is-open" : "")} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0V8zM12 18v4" />
        </svg>
        <span>{t("connectors.chat.row")}</span>
        <span className="chat-attach-count">{n}</span>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 6 6 6-6 6" />
        </svg>
      </button>
      {open && (
        <div className="chat-attach-sub" role="menu">
          <div className="cn-menu-body" data-cn-menu>
            <div className="cn-mhead">
              <b>{t("connectors.chat.remoteNote")}</b>
              <span className="cn-count">{t("connectors.menu.active", { n })}</span>
            </div>
            {!connectors && <div className="cn-note is-menu">{t("common.loading")}</div>}
            {connectors && list.length === 0 && <div className="cn-note is-menu">{t("connectors.chat.remoteEmpty")}</div>}
            {list.map(row)}
            {changed && (
              <div className="cn-pend">
                <button
                  type="button"
                  className="cn-btn is-small is-primary"
                  onClick={() => {
                    resetChanged();
                    close();
                    reopen();
                  }}
                >
                  {t("connectors.menu.reopen")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
