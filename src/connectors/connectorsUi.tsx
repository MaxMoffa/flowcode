import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { CLI_INFO } from "../agents/cliInfo";
import { useProfiles } from "../profiles/profiles";
import { useOutsideClose } from "../hooks/useOutsideClose";
import { logoOf } from "./catalog";
import type { Equivalent, EquivalentCtx } from "./connectorCommands";
import { loginHint } from "./connectorCommands";
import type { ConnAgent, ConnEntry } from "./connectorsApi";
import "./connectors.css";

export const AGENT_COLORS: Record<ConnAgent, string> = { claude: "#c9975a", codex: "#8fb3c9", opencode: "#b48ead", cline: "#9db984" };

export const agentName = (a: ConnAgent) => CLI_INFO[a].name;

/** The default profile plus the named ones, as chips and labels use them. `id: null` = default. */
export interface ProfileOption {
  id: string | null;
  name: string;
  color: string;
  dir: string | null;
}

export function useProfileOptions(): ProfileOption[] {
  const { t } = useI18n();
  const { profiles } = useProfiles();
  return useMemo(
    () => [
      { id: null, name: t("connectors.profile.default"), color: "#9db984", dir: null },
      ...profiles.map((p) => ({ id: p.id, name: p.name, color: p.color, dir: p.dir })),
    ],
    [profiles, t],
  );
}

export const isWindows = () => typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);

export function useEquivalentCtx(): (profile: string | null) => EquivalentCtx {
  const { t } = useI18n();
  const options = useProfileOptions();
  return (profile) => ({ profileDir: options.find((o) => o.id === profile)?.dir ?? null, windows: isWindows(), removedMark: t("connectors.equiv.removed") });
}

export function ConnLogo({ name, size = 28 }: { name: string; size?: number }) {
  const { color, letter } = logoOf(name);
  return (
    <span className="cn-logo" style={{ background: color, width: size, height: size, fontSize: Math.round(size * 0.42) }} aria-hidden="true">
      {letter}
    </span>
  );
}

/** Why a connector can't start on this PC. */
export function ProblemText({ problem }: { problem: NonNullable<ConnEntry["problem"]> }) {
  const { t } = useI18n();
  return <>{problem.kind === "wsl" ? t("connectors.problem.wsl") : t("connectors.problem.missing", { program: problem.program })}</>;
}

export function AgentDot({ agent }: { agent: ConnAgent }) {
  return <span className="cn-agent-dot" style={{ background: AGENT_COLORS[agent] }} />;
}

export function AgentTag({ agent }: { agent: ConnAgent }) {
  return (
    <span className="cn-tag">
      <AgentDot agent={agent} />
      {agentName(agent)}
    </span>
  );
}

export function ProfileDot({ color }: { color: string }) {
  return <span className="cn-profile-dot" style={{ background: color }} />;
}

export function ConnSwitch({ on, locked, title, label, onChange }: { on: boolean; locked?: boolean; title?: string; label: string; onChange?: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={title}
      disabled={locked}
      className={"cn-switch" + (on ? " is-on" : "") + (locked ? " is-locked" : "")}
      onClick={(e) => {
        e.stopPropagation();
        onChange?.(!on);
      }}
    />
  );
}

export function Chip({ on, disabled, title, onClick, children }: { on?: boolean; disabled?: boolean; title?: string; onClick?: () => void; children: ReactNode }) {
  return (
    <button type="button" className={"cn-chip" + (on ? " is-on" : "") + (disabled ? " is-disabled" : "")} disabled={disabled} title={title} aria-pressed={on} onClick={onClick}>
      {children}
    </button>
  );
}

/** "Equivale a, da terminale": exactly what the user would type or edit by hand. */
export function EquivalentBox({ items }: { items: Equivalent[] }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const text = items.map((i) => (i.sh ? `$ ${i.sh}` : `${i.file}\n${i.text}`)).join("\n");
  const copyText = items.map((i) => i.sh ?? (i.file ? `${i.file}\n${i.text ?? ""}` : i.text ?? "")).join("\n");
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);
  return (
    <div className="cn-equiv">
      <div className="cn-equiv-head">
        <span>{t("connectors.equiv")}</span>
        <button
          type="button"
          className="cn-link"
          onClick={() => void navigator.clipboard.writeText(copyText).then(() => setCopied(true)).catch(() => {})}
        >
          {copied ? t("common.copied") : t("connectors.copy")}
        </button>
      </div>
      <pre className="cn-equiv-body" title={text}>
        {items.map((i, n) =>
          i.sh ? (
            <code key={n} className="cn-equiv-line">{`$ ${i.sh}`}</code>
          ) : (
            <span key={n} className="cn-equiv-file">
              <span className="cn-equiv-path">{i.file}</span>
              <code>{i.text}</code>
            </span>
          ),
        )}
      </pre>
    </div>
  );
}

/** The login command of a server, shown under its row until the user has run it. */
export function LoginHint({ agent, name, menu }: { agent: ConnAgent; name: string; menu?: boolean }) {
  const { t } = useI18n();
  const hint = loginHint(agent, name);
  return (
    <div className={"cn-note" + (menu ? " is-menu" : "")}>
      {hint.sh ? t("connectors.loginTerminal", { agent: agentName(agent) }) : t("connectors.loginChat", { agent: agentName(agent) })} <code>{hint.sh ?? hint.chat}</code>
    </div>
  );
}

export interface RowAction {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  separatorBefore?: boolean;
}

/** The "⋯" button of a row with its opaque dropdown. */
export function RowMenu({ actions }: { actions: RowAction[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useOutsideClose(open, [ref], () => setOpen(false), { escape: true });
  return (
    <span className="cn-more-wrap" ref={ref}>
      <button type="button" className={"cn-more" + (open ? " is-open" : "")} aria-haspopup="menu" aria-expanded={open} title={t("connectors.more")} onClick={() => setOpen((o) => !o)}>
        ⋯
      </button>
      {open && (
        <div className="cn-menu" role="menu">
          {actions.map((a) => (
            <div key={a.label}>
              {a.separatorBefore && <div className="cn-menu-sep" />}
              <button
                type="button"
                role="menuitem"
                className={"cn-menu-item" + (a.danger ? " is-danger" : "")}
                onClick={() => {
                  setOpen(false);
                  a.onSelect();
                }}
              >
                {a.label}
              </button>
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
