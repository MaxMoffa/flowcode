import type { ChatConnector } from "../../shared/remote-types";
import { t, type Key } from "./i18n";

const SCOPES: { scope: ChatConnector["scope"]; title: Key }[] = [
  { scope: "user", title: "plusScopeUser" },
  { scope: "project", title: "plusScopeProject" },
  { scope: "local", title: "plusScopeLocal" },
];

interface ChatConnectorsProps {
  connectors: ChatConnector[];
  onToggle: (id: string, on: boolean) => void;
  /** Connectors apply when the agent starts: offered after a change. */
  onReopen?: () => void;
  /** True once something was switched in this chat. */
  changed?: boolean;
}

/**
 * The "In this chat" section of the "+" drawer: the chat's connectors in groups by scope, each with its
 * state and a switch. Pure view: the data and the callbacks come from the parent (host cap "chatConnectors",
 * not served by any desktop yet).
 */
export function ChatConnectors({ connectors, onToggle, onReopen, changed = false }: ChatConnectorsProps) {
  if (connectors.length === 0) return null;
  return (
    <section className="plus-conns">
      <h3 className="plus-h">{t("plusConnTitle")}</h3>
      {SCOPES.map(({ scope, title }) => {
        const rows = connectors.filter((c) => c.scope === scope);
        if (rows.length === 0) return null;
        return (
          <div key={scope} className="plus-group">
            <h4>{t(title)}</h4>
            {rows.map((c) => (
              <div key={c.id + c.agent} className="plus-conn">
                <span className="plus-conn-ic" aria-hidden="true">
                  {c.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="plus-conn-text">
                  <b>{c.name}</b>
                  <small>{c.needsLogin ? t("plusConnLogin") : c.on ? t("plusConnOn") : t("plusConnOff")}</small>
                </span>
                <button type="button" role="switch" aria-checked={c.on} aria-label={c.name} disabled={c.needsLogin} className={"switch" + (c.on ? " on" : "")} onClick={() => onToggle(c.id, !c.on)}>
                  <i />
                </button>
              </div>
            ))}
          </div>
        );
      })}
      <p className="plus-note">
        {t("plusConnNote")}
        {changed && onReopen && (
          <button type="button" className="plus-link" onClick={onReopen}>
            {t("plusReopen")}
          </button>
        )}
      </p>
    </section>
  );
}
