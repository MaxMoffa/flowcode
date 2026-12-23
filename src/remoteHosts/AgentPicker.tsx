import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { AgentCli } from "../../shared/agentRegistry";
import { cliName } from "../agents/cliInfo";
import { t, useI18n } from "../i18n";
import type { AgentReadiness } from "./hostAgentStates";

interface Props {
  chosen: AgentCli;
  agents: readonly AgentCli[];
  states: Partial<Record<AgentCli, AgentReadiness>>;
  /** This person may install it on the host. */
  canInstall: (cli: AgentCli) => boolean;
  disabled?: boolean;
  onPick: (cli: AgentCli) => void;
  onSignIn: (cli: AgentCli) => void;
  onInstall: (cli: AgentCli) => void;
  /** Absent where the choice cannot be saved, or it already is the default. */
  onMakeDefault?: () => void;
}

const stateLabel = (s: AgentReadiness) => (s === "signin" ? t("launcher.agent.signin") : s === "missing" ? t("launcher.agent.missing") : s === "ready" ? t("launcher.agent.ready") : "");

/** The chip next to the launcher's main button: the chosen agent, and a menu with every agent's state and next step. */
export function AgentPicker({ chosen, agents, states, canInstall, disabled, onPick, onSignIn, onInstall, onMakeDefault }: Props) {
  useI18n();
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });
  const chip = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const items = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemradio"]') ?? []);

  function close() {
    setOpen(false);
    chip.current?.focus();
  }

  // Drawn on the page's body so nothing clips it; it sits near the bottom, so it opens upwards when below is too short.
  useLayoutEffect(() => {
    if (!open || !chip.current || !menu.current) return;
    const at = chip.current.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = menu.current;
    const left = Math.max(8, Math.min(at.left, window.innerWidth - width - 8));
    const below = window.innerHeight - at.bottom - 12;
    setPlace(below >= height || below >= at.top ? { left, top: at.bottom + 4, maxHeight: below } : { left, bottom: window.innerHeight - at.top + 4, maxHeight: at.top - 12 });
  }, [open, agents.length]);

  const shown = open && place.visibility !== "hidden";
  useEffect(() => {
    if (shown) (menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? items()[0])?.focus();
  }, [shown]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      const target = e.target as Node;
      if (!menu.current?.contains(target) && !chip.current?.contains(target)) setOpen(false);
    };
    const gone = () => setOpen(false);
    window.addEventListener("mousedown", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", gone);
    return () => {
      window.removeEventListener("mousedown", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", gone);
    };
  }, [open]);

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      return close();
    }
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? (at + 1) % list.length : e.key === "ArrowUp" ? (at - 1 + list.length) % list.length : e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    list[next]?.focus();
  }

  const run = (fn: (cli: AgentCli) => void, cli: AgentCli) => {
    close();
    fn(cli);
  };

  const dot = (s: AgentReadiness) => <i className={"pl-dot is-" + s} aria-hidden="true" />;
  const state = states[chosen] ?? "unknown";

  return (
    <>
      <button
        ref={chip}
        type="button"
        className="settings-choice pl-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={[t("launcher.agent.choose"), cliName(chosen), stateLabel(state)].filter(Boolean).join(", ")}
        disabled={disabled}
        onClick={() => {
          setPlace({ visibility: "hidden" });
          setOpen((v) => !v);
        }}
      >
        {dot(state)}
        {cliName(chosen)}
        <span aria-hidden="true">▾</span>
      </button>
      {open &&
        createPortal(
          <div ref={menu} className="pl-menu" role="menu" aria-label={t("launcher.agent.choose")} style={place} onKeyDown={onKey}>
            {agents.map((cli) => {
              const s = states[cli] ?? "unknown";
              if (s === "ready" || s === "unknown")
                return (
                  <button key={cli} type="button" role="menuitemradio" aria-checked={cli === chosen} className="pl-menu-row is-pick" onClick={() => run(onPick, cli)}>
                    {dot(s)}
                    <b>{cliName(cli)}</b>
                    <span className="pl-menu-state">{stateLabel(s)}</span>
                  </button>
                );
              return (
                <div key={cli} className="pl-menu-row" role="none">
                  {dot(s)}
                  <b>{cliName(cli)}</b>
                  <span className="pl-menu-state">{stateLabel(s)}</span>
                  {s === "signin" ? (
                    <button type="button" role="menuitem" className="pl-link" aria-label={`${t("launcher.agent.signIn")} ${cliName(cli)}`} onClick={() => run(onSignIn, cli)}>
                      {t("launcher.agent.signIn")}
                    </button>
                  ) : canInstall(cli) ? (
                    <button type="button" role="menuitem" className="pl-link" aria-label={`${t("launcher.agent.install")} ${cliName(cli)}`} onClick={() => run(onInstall, cli)}>
                      {t("launcher.agent.install")}
                    </button>
                  ) : (
                    <span className="pl-menu-state">{t("launcher.agent.askAdmin")}</span>
                  )}
                </div>
              );
            })}
            <div className="pl-menu-foot" role="none">
              <span className="pl-menu-state">{t("launcher.agent.onlyThis")}</span>
              {onMakeDefault && (
                <button
                  type="button"
                  role="menuitem"
                  className="pl-link"
                  onClick={() => {
                    close();
                    onMakeDefault();
                  }}
                >
                  {t("launcher.agent.makeDefault")}
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
