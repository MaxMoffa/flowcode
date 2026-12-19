import { flowClient } from "./flowSpace/flowState";

/** A page outside the app: a new browser tab, or - inside Flow's sandboxed frame, where `window.open` is blocked -
 * Flow's `external` (its own tab, or the phone's browser). Standalone it is exactly `window.open`. */
export function openExternal(url: string) {
  const client = flowClient();
  if (client) client.external(url);
  else window.open(url, "_blank", "noopener");
}
