// What the core's `login` command rejects with, as the screen shows it. The host answers the fatal error
// `invalid`, `disabled` or `rate:<seconds>`; anything else (dial timeout, closed link) is a network problem.

export type LoginFailure = { code: "invalid" | "disabled" | "rate" | "network"; retryAfter?: number };

/** Seconds to wait when the host gives no number. */
const DEFAULT_RATE_S = 30;

export function loginFailure(reason: unknown): LoginFailure {
  const text = String((reason as { message?: string } | null)?.message ?? reason ?? "");
  if (text.startsWith("rate")) return { code: "rate", retryAfter: Math.max(1, Number(text.split(":")[1]) || DEFAULT_RATE_S) };
  if (text.includes("disabled")) return { code: "disabled" };
  if (text.includes("invalid")) return { code: "invalid" };
  return { code: "network" };
}

/** The core says `login_required` (as the connection's error) when the host wants an account's name and password. */
export const LOGIN_REQUIRED = "login_required";
