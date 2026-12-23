import { lazy, Suspense, useMemo } from "react";
import { createPortal } from "react-dom";
import type { AgentCli } from "../../shared/agentRegistry";
import { t, useI18n } from "../i18n";
import { hostProviderAuthTransport, markSignedIn } from "../settings/hostAgents";

/** Loaded when a sign-in opens: it brings xterm along. */
const ProviderAuthDialog = lazy(() => import("../../shared/ProviderAuthDialog").then((m) => ({ default: m.ProviderAuthDialog })));

/** The sign-in dialog of an agent on a host. `onSignedIn` fires once it worked; the dialog stays until `onClose`, unless the caller unmounts it. */
export function HostSignIn({ hostId, cli, profile = null, onClose, onSignedIn }: { hostId: string; cli: AgentCli; profile?: string | null; onClose: () => void; onSignedIn?: () => void }) {
  const { language } = useI18n();
  const transport = useMemo(() => hostProviderAuthTransport(hostId), [hostId]);
  return createPortal(
    <Suspense fallback={null}>
      <ProviderAuthDialog
        target={{ cli, profile, profileName: profile || t("agents.profile.default") }}
        transport={transport}
        remote
        language={language === "it" ? "it" : "en"}
        onClose={onClose}
        onSuccess={(state) => {
          if (!state.authenticated) return;
          markSignedIn(hostId, state.cli);
          onSignedIn?.();
        }}
        onOpenUrl={(url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        }}
      />
    </Suspense>,
    document.body,
  );
}
