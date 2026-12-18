/** What a terminal's screen says about a usage limit this check, so a limit is acted on once.
 * `tracked` holds the limits already seen or handled; `seen` the tabs observed before. A limit already on screen when a tab is first
 * observed (a restored tab) is old news; the tracking is dropped when the notice leaves the screen, so the next one counts again. */
export function limitVerdict(tracked: Set<string>, seen: Set<string>, key: string, onScreen: boolean): "live" | "skip" | "none" {
  const known = seen.has(key);
  seen.add(key);
  if (!onScreen) {
    tracked.delete(key);
    return "none";
  }
  if (tracked.has(key)) return "skip";
  tracked.add(key);
  return known ? "live" : "skip";
}
