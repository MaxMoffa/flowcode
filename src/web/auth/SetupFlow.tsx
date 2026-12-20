import { useMemo, useRef, useState } from "react";
// Registers every builtin step component (see WelcomeFlow.tsx for why this side-effect import is needed).
import "@flowkit-io/react";
import { FlowOverlay } from "@flowkit-io/react/overlay";
import "@flowkit-io/react/style.css";
import "../../welcome/welcome-overrides.css";
import { useTheme } from "../../themes/ThemeContext";
import { flowThemeForPalette } from "../../welcome/flowcodeFlowTheme";
import { useI18n } from "../../i18n";
import { AuthError, changePassword, login, patchMe, setup, type AuthUser, type HostBrief } from "./authApi";
import { EMPTY_DRAFT, SetupDraftProvider, type SetupDraft } from "./SetupDraft";
import { buildFirstLoginFlow, buildSetupFlow } from "./setupFlowConfig";
import "./AccountStepViews";
import "./auth.css";

/** The server's refusal as the text a person reads (shown on the review step by flowkit). */
function setupMessage(err: unknown, t: ReturnType<typeof useI18n>["t"]): string {
  if (err instanceof AuthError) {
    if (err.code === "weak") return t("auth.error.weak");
    if (err.code === "name") return t("auth.error.name");
    if (err.code === "exists") return t("auth.error.exists");
    if (err.code === "invalid") return t("auth.error.currentWrong");
  }
  return t("auth.setup.failed");
}

function useFlowChrome() {
  const { theme, paletteId, contrast } = useTheme();
  const flowTheme = useMemo(() => flowThemeForPalette(paletteId, contrast), [paletteId, contrast]);
  return { flowTheme, mode: theme };
}

/** The confirmation step's own button resets flowkit to the first step; that second "initial" is the "finished" signal (as in WelcomeFlow). */
function useFinishSignal(onFinish: () => void) {
  const hits = useRef(0);
  return (info: { direction: string }) => {
    if (info.direction !== "initial") return;
    hits.current += 1;
    if (hits.current > 1) onFinish();
  };
}

/** First run of a fresh host: no user exists yet. Creates the admin and the host's name, then reloads into the app. */
export function SetupFlow({ host }: { host: HostBrief }) {
  const { t, language } = useI18n();
  const { flowTheme, mode } = useFlowChrome();
  const [draft, setDraft] = useState<SetupDraft>(EMPTY_DRAFT);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const flow = useMemo(() => buildSetupFlow({ projects: "~/progetti" }), [language]);
  const onStep = useFinishSignal(() => window.location.reload());

  async function onSubmit(answers: Record<string, unknown>) {
    const hostName = String(answers.machine ?? "").trim() || host.name;
    const agent = String(Array.isArray(answers.agent) ? answers.agent[0] : answers.agent ?? "claude");
    try {
      await setup({ hostName, display: draft.display.trim(), name: draft.username, password: draft.password, defaultAgent: agent });
    } catch (err) {
      // Someone else finished the setup first: the page just needs to reload into the login.
      if (err instanceof AuthError && err.code === "exists") window.setTimeout(() => window.location.reload(), 1500);
      throw new Error(setupMessage(err, t));
    }
    // The new admin goes straight in; if the server did not start the session itself this does.
    await login(draft.username, draft.password).catch(() => null);
  }

  return (
    <SetupDraftProvider draft={draft} patch={(p) => setDraft((d) => ({ ...d, ...p }))}>
      <div className="auth-page auth-flow-host">
        <FlowOverlay
          flow={flow}
          theme={flowTheme}
          mode={mode}
          open
          onOpenChange={() => {}}
          onSubmit={onSubmit}
          onSubmitError={(e: unknown) => (e instanceof Error ? e.message : t("auth.setup.failed"))}
          onStepChange={onStep}
          initialAnswers={{ machine: host.name, agent: "claude" }}
          presentation="fullscreen"
          dismissible={false}
          showCloseButton={false}
          ariaLabel={t("auth.setup.title")}
        />
      </div>
    </SetupDraftProvider>
  );
}

/** A user the admin created, at the first sign-in: replaces the temporary password, picks the default agent. */
export function FirstLoginFlow({ user, onDone }: { user: AuthUser; onDone: () => void }) {
  const { t, language } = useI18n();
  const { flowTheme, mode } = useFlowChrome();
  const [draft, setDraft] = useState<SetupDraft>(EMPTY_DRAFT);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const flow = useMemo(() => buildFirstLoginFlow(), [language]);
  const onStep = useFinishSignal(onDone);

  async function onSubmit(answers: Record<string, unknown>) {
    const agent = String(Array.isArray(answers.agent) ? answers.agent[0] : answers.agent ?? "claude");
    try {
      await changePassword(draft.current, draft.next);
      await patchMe({ defaultAgent: agent });
    } catch (err) {
      throw new Error(setupMessage(err, t));
    }
  }

  return (
    <SetupDraftProvider draft={draft} patch={(p) => setDraft((d) => ({ ...d, ...p }))}>
      <div className="auth-page auth-flow-host">
        <FlowOverlay
          flow={flow}
          theme={flowTheme}
          mode={mode}
          open
          onOpenChange={() => {}}
          onSubmit={onSubmit}
          onSubmitError={(e: unknown) => (e instanceof Error ? e.message : t("auth.setup.failed"))}
          onStepChange={onStep}
          initialAnswers={{ agent: user.defaultAgent ?? "claude" }}
          presentation="fullscreen"
          dismissible={false}
          showCloseButton={false}
          ariaLabel={t("auth.first.title")}
        />
      </div>
    </SetupDraftProvider>
  );
}
