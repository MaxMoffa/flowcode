import { flowClient } from "./flowSpace/flowState";
import { directOf } from "./framePreview";

/** A page outside the app: a new browser tab, or - inside Flow's sandboxed frame, where `window.open` is blocked -
 * Flow's `external` (its own tab, or the phone's browser). Standalone it is exactly `window.open`. */
export function openExternal(address: string) {
  // A dev server or a file of the host goes through the host's direct address (the frame's own path only works in the frame).
  const url = directOf(address);
  const client = flowClient();
  if (client) client.external(url);
  else window.open(url, "_blank", "noopener");
}
