import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { ThemeProvider } from "../../themes/ThemeContext";
import { useI18n } from "../../i18n";
import { login as apiLogin, fetchMe, type AuthUser, type HostBrief } from "./authApi";
import { requestWelcome, setAuth } from "./authStore";
import { LoginSplit } from "./LoginSplit";
import { ConnectionOverlay } from "./ConnectionOverlay";
import { ConnectingCard, UnreachableCard } from "./ConnectionStates";
import "./auth.css";

const App = lazy(() => import("../../App"));
const SetupFlow = lazy(() => import("./SetupFlow").then((m) => ({ default: m.SetupFlow })));
const FirstLoginFlow = lazy(() => import("./SetupFlow").then((m) => ({ default: m.FirstLoginFlow })));

type Phase =
  | { k: "checking" }
  | { k: "unreachable"; at: number }
  | { k: "anon"; setup: boolean; host: HostBrief }
  | { k: "first"; user: AuthUser; host: HostBrief }
  | { k: "ready"; user: AuthUser; host: HostBrief };

/** How long the "server unreachable" card waits before it asks again. */
const RETRY_MS = 4000;

function Page({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <div className="auth-page">{children}</div>
    </ThemeProvider>
  );
}

/** The web build's door: asks `/auth/me` before the app boots. No user yet -> the first-run flow; signed out -> the split
 * sign-in; a temporary password -> the short first-sign-in flow; otherwise the app, with the user in `authStore`. */
export function AuthGate() {
  useI18n();
  const [phase, setPhase] = useState<Phase>({ k: "checking" });

  const check = useCallback(async () => {
    const me = await fetchMe();
    if (me.kind === "unreachable") return setPhase({ k: "unreachable", at: Date.now() + RETRY_MS });
    if (me.kind === "anon") return setPhase({ k: "anon", setup: me.setup, host: me.host });
    setAuth(me.user, me.host);
    setPhase(me.user.mustChangePassword ? { k: "first", user: me.user, host: me.host } : { k: "ready", user: me.user, host: me.host });
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  // The server is not there: ask again by itself.
  useEffect(() => {
    if (phase.k !== "unreachable") return;
    const id = setTimeout(() => void check(), Math.max(0, phase.at - Date.now()));
    return () => clearTimeout(id);
  }, [phase, check]);

  if (phase.k === "checking") {
    return (
      <Page>
        <ConnectingCard cover={false} />
      </Page>
    );
  }
  if (phase.k === "unreachable") {
    return (
      <Page>
        <UnreachableCard retryAt={phase.at} cover={false} onRetry={() => void check()} />
      </Page>
    );
  }
  if (phase.k === "anon") {
    if (phase.setup) {
      return (
        <ThemeProvider>
          <Suspense fallback={null}>
            <SetupFlow host={phase.host} />
          </Suspense>
        </ThemeProvider>
      );
    }
    return (
      <Page>
        <LoginSplit
          host={phase.host}
          variant="page"
          onSubmit={async (name, password) => {
            await apiLogin(name, password);
            await check();
          }}
        />
      </Page>
    );
  }
  if (phase.k === "first") {
    return (
      <ThemeProvider>
        <Suspense fallback={null}>
          <FirstLoginFlow
            user={phase.user}
            onDone={() => {
              requestWelcome();
              void check();
            }}
          />
        </Suspense>
      </ThemeProvider>
    );
  }
  return <ReadyApp />;
}

/** The signed-in app plus the connection states over it. */
function ReadyApp() {
  const [started, setStarted] = useState(false);
  useEffect(() => {
    let live = true;
    void import("../boot").then((m) => {
      m.startWebHost();
      if (live) setStarted(true);
    });
    return () => {
      live = false;
    };
  }, []);
  if (!started) return null;
  return (
    <>
      <Suspense fallback={null}>
        <App />
      </Suspense>
      <ConnectionOverlay />
    </>
  );
}
