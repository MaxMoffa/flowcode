import { t } from "../i18n";

const ERRORS = ["bad-link", "bad-url", "insecure", "denied", "unreachable"] as const;

/** The sentence for what `remote_relay_probe` / `remote_relay_set` rejected with. */
export function relayErrorText(error: unknown): string {
  const known = ERRORS.find((e) => e === error);
  return known ? t(`settings.remote.relay.error.${known}`) : t("settings.remote.relay.error.other", { error: String(error) });
}

/** A relay's address without the scheme and the trailing slash. */
export const relayAddress = (url: string): string => url.replace(/^https?:\/\//, "").replace(/\/+$/, "");
