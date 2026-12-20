import { parseFlow } from "@flowkit-io/core";
import { AGENT_CLIS, CLI_INFO } from "../../agents/cliInfo";
import { currentLanguage, t } from "../../i18n";
import "./accountSteps";

/** A dot per agent in the picker (the flow's cards take an emoji, not a CSS colour). */
const AGENT_EMOJI: Record<string, string> = { claude: "🟠", codex: "🟢", vibe: "🟡", gemini: "🔵", opencode: "🟣", cline: "⚪" };

const agentOptions = () =>
  AGENT_CLIS.map((cli) => ({ value: cli, label: CLI_INFO[cli].name, emoji: AGENT_EMOJI[cli] ?? "🤖" }));

/** The first-run flow of a fresh Docker host: intro, machine name, admin account, default agent, review, done.
 * Same engine and theme as the welcome and installer flows. Built on demand, in the UI language. */
export function buildSetupFlow(summary: { projects: string }) {
  return parseFlow({
    id: "flowcode-docker-setup",
    title: t("auth.setup.title"),
    locale: currentLanguage(),
    disableBack: false,
    texts: { continue: t("welcome.continue"), submit: t("auth.setup.submit"), paymentFailed: t("auth.setup.failed") },
    steps: [
      {
        id: "intro",
        type: "intro",
        key: "welcome",
        title: t("auth.setup.title"),
        subtitle: t("auth.setup.intro"),
        cta: t("auth.setup.start"),
        image: { kind: "emoji", value: "🐸" },
      },
      {
        id: "machine",
        type: "text",
        key: "machine",
        title: t("auth.setup.machine.title"),
        subtitle: t("auth.setup.machine.subtitle"),
        image: { kind: "emoji", value: "🖥️" },
        required: true,
        minLength: 1,
        maxLength: 48,
      },
      {
        id: "account",
        type: "fcAccount",
        key: "account",
        title: t("auth.setup.account.title"),
        subtitle: t("auth.setup.account.subtitle"),
        image: { kind: "emoji", value: "👤" },
      },
      {
        id: "agent",
        type: "select-cards",
        key: "agent",
        title: t("auth.setup.agent.title"),
        subtitle: t("auth.setup.agent.subtitle"),
        image: { kind: "emoji", value: "✨" },
        options: agentOptions(),
      },
      {
        id: "review",
        type: "review",
        key: "review",
        mode: "final",
        title: t("auth.setup.review.title"),
        subtitle: t("auth.setup.review.subtitle", { projects: summary.projects }),
        image: { kind: "emoji", value: "✅" },
        submitLabel: t("auth.setup.submit"),
      },
      {
        id: "done",
        type: "confirmation",
        key: "done",
        title: t("auth.setup.done.title"),
        message: t("auth.setup.done.message"),
        primaryCta: t("auth.setup.done.cta"),
        showRestartButton: false,
        emoji: "🚀",
      },
    ],
  });
}

/** What a user created by the admin sees at the first sign-in: change the temporary password, pick the default agent. The
 * existing welcome flow follows. */
export function buildFirstLoginFlow() {
  return parseFlow({
    id: "flowcode-docker-first-login",
    title: t("auth.first.title"),
    locale: currentLanguage(),
    disableBack: false,
    texts: { continue: t("welcome.continue"), submit: t("auth.first.submit"), paymentFailed: t("auth.setup.failed") },
    steps: [
      {
        id: "intro",
        type: "intro",
        key: "welcome",
        title: t("auth.first.title"),
        subtitle: t("auth.first.intro"),
        cta: t("auth.setup.start"),
        image: { kind: "emoji", value: "🐸" },
      },
      {
        id: "password",
        type: "fcPassword",
        key: "password",
        title: t("auth.first.password.title"),
        subtitle: t("auth.first.password.subtitle"),
        image: { kind: "emoji", value: "🔑" },
      },
      {
        id: "agent",
        type: "select-cards",
        key: "agent",
        title: t("auth.setup.agent.title"),
        subtitle: t("auth.setup.agent.subtitle"),
        image: { kind: "emoji", value: "✨" },
        options: agentOptions(),
      },
      {
        id: "review",
        type: "review",
        key: "review",
        mode: "final",
        title: t("auth.first.review.title"),
        subtitle: t("auth.first.review.subtitle"),
        image: { kind: "emoji", value: "✅" },
        submitLabel: t("auth.first.submit"),
      },
      {
        id: "done",
        type: "confirmation",
        key: "done",
        title: t("auth.first.done.title"),
        message: t("auth.first.done.message"),
        primaryCta: t("auth.first.done.cta"),
        showRestartButton: false,
        emoji: "🚀",
      },
    ],
  });
}
