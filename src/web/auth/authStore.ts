import { useSyncExternalStore } from "react";
import type { AuthUser, HostBrief } from "./authApi";

interface AuthState {
  user: AuthUser | null;
  host: HostBrief | null;
}

let state: AuthState = { user: null, host: null };
const subs = new Set<() => void>();

/** The signed-in user and the host's brief, kept by the gate (see AuthGate) for the app under it. */
export function setAuth(user: AuthUser | null, host: HostBrief | null) {
  state = { user, host };
  subs.forEach((fn) => fn());
}

export const getAuth = (): AuthState => state;

function subscribe(fn: () => void) {
  subs.add(fn);
  return () => void subs.delete(fn);
}

/** The signed-in user (null outside the web build and before the gate lets the app in). */
export const useAuthUser = (): AuthUser | null => useSyncExternalStore(subscribe, () => state.user);
export const useAuthHost = (): HostBrief | null => useSyncExternalStore(subscribe, () => state.host);

let welcome = false;
/** A user who just finished the first-sign-in flow gets the welcome tour (once, this page load). */
export const requestWelcome = () => {
  welcome = true;
};
export const welcomeRequested = (): boolean => welcome;
