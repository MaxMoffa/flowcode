import { useEffect } from "react";
import { resolveContentText } from "@flowkit-io/core";
import { registerStepComponent, type StepComponentProps } from "@flowkit-io/react";
import { useI18n } from "../../i18n";
import { deriveUsername, MIN_PASSWORD, USERNAME_RE } from "./authApi";
import { useSetupDraft } from "./SetupDraft";
import type { AccountStep, PasswordStep } from "./accountSteps";
import "./accountSteps";

/** The title slot flowkit's own steps use (`.fk-title-icon`). */
function Heading({ step, flow }: Pick<StepComponentProps<AccountStep | PasswordStep>, "step" | "flow">) {
  const title = step.title !== undefined ? resolveContentText(flow, step.title) : undefined;
  const subtitle = step.subtitle !== undefined ? resolveContentText(flow, step.subtitle) : undefined;
  return (
    <>
      {(step.image || title) && (
        <h2 className="fk-title">
          {step.image && <span className="fk-title-icon">{step.image.value}</span>}
          {title}
        </h2>
      )}
      {subtitle && <p className="fk-subtitle">{subtitle}</p>}
    </>
  );
}

export function accountProblem(display: string, username: string, password: string): "display" | "username" | "password" | null {
  if (!display.trim()) return "display";
  if (!USERNAME_RE.test(username)) return "username";
  if (password.length < MIN_PASSWORD) return "password";
  return null;
}

export function passwordProblem(current: string, next: string, repeat: string): "current" | "weak" | "mismatch" | null {
  if (!current) return "current";
  if (next.length < MIN_PASSWORD) return "weak";
  if (next !== repeat) return "mismatch";
  return null;
}

function AccountStepView({ step, flow, onChange }: StepComponentProps<AccountStep>) {
  const { t } = useI18n();
  const { draft, patch } = useSetupDraft();
  const problem = accountProblem(draft.display, draft.username, draft.password);

  // The answer tracks validity, so flowkit's own "Next" gate does the blocking.
  useEffect(() => {
    onChange(problem === null ? draft.display.trim() : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problem, draft.display]);

  return (
    <div className="fk-step">
      <Heading step={step} flow={flow} />
      <div className="auth-step-fields">
        <label className="auth-field">
          <span>{t("auth.field.display")}</span>
          <input
            className="fk-input"
            value={draft.display}
            autoFocus
            maxLength={48}
            onChange={(e) => {
              const display = e.target.value;
              patch(draft.userEdited ? { display } : { display, username: deriveUsername(display) });
            }}
          />
        </label>
        <label className="auth-field">
          <span>{t("auth.field.user")}</span>
          <input
            className="fk-input"
            value={draft.username}
            autoCapitalize="none"
            spellCheck={false}
            autoComplete="username"
            onChange={(e) => patch({ username: e.target.value.toLowerCase(), userEdited: true })}
          />
        </label>
        {draft.username && !USERNAME_RE.test(draft.username) && <span className="auth-step-hint is-error">{t("auth.setup.usernameRule")}</span>}
        <label className="auth-field">
          <span>{t("auth.field.password")}</span>
          <input className="fk-input" type="password" value={draft.password} autoComplete="new-password" onChange={(e) => patch({ password: e.target.value })} />
        </label>
        <span className={"auth-step-hint" + (draft.password.length >= MIN_PASSWORD ? " is-ok" : "")}>{t("auth.password.min", { n: MIN_PASSWORD })}</span>
      </div>
    </div>
  );
}

function PasswordStepView({ step, flow, onChange }: StepComponentProps<PasswordStep>) {
  const { t } = useI18n();
  const { draft, patch } = useSetupDraft();
  const problem = passwordProblem(draft.current, draft.next, draft.repeat);

  useEffect(() => {
    onChange(problem === null ? "ok" : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problem]);

  return (
    <div className="fk-step">
      <Heading step={step} flow={flow} />
      <div className="auth-step-fields">
        <label className="auth-field">
          <span>{t("auth.password.current")}</span>
          <input className="fk-input" type="password" value={draft.current} autoFocus autoComplete="current-password" onChange={(e) => patch({ current: e.target.value })} />
        </label>
        <label className="auth-field">
          <span>{t("auth.password.new")}</span>
          <input className="fk-input" type="password" value={draft.next} autoComplete="new-password" onChange={(e) => patch({ next: e.target.value })} />
        </label>
        <label className="auth-field">
          <span>{t("auth.password.repeat")}</span>
          <input className="fk-input" type="password" value={draft.repeat} autoComplete="new-password" onChange={(e) => patch({ repeat: e.target.value })} />
        </label>
        {draft.repeat && draft.next !== draft.repeat ? (
          <span className="auth-step-hint is-error">{t("auth.password.mismatch")}</span>
        ) : (
          <span className={"auth-step-hint" + (draft.next.length >= MIN_PASSWORD ? " is-ok" : "")}>{t("auth.password.min", { n: MIN_PASSWORD })}</span>
        )}
      </div>
    </div>
  );
}

registerStepComponent<AccountStep>("fcAccount", AccountStepView);
registerStepComponent<PasswordStep>("fcPassword", PasswordStepView);
