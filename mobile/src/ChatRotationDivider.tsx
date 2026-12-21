import type { ChatRotation } from "./remote";
import { agentName } from "./common";
import { t } from "./i18n";
import { AgentLogo } from "./icons";
import { isHandoff, rotationClis } from "./handoffSegments";
import "./handoff.css";

/** The thin divider an account switch leaves in the timeline (desktop: src/chat/RotationDivider.tsx). */
export function ChatRotationDivider({ rotation: r }: { rotation: ChatRotation }) {
  const { from, to } = rotationClis(r);
  if (isHandoff(r) && to && !r.failed) {
    const when = new Date(r.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return (
      <div className="chat-rotation is-handoff" role="separator">
        <span>
          {from && <AgentLogo cli={from} size={14} />}
          {from && <i className="ho-arrow" aria-hidden="true">→</i>}
          <AgentLogo cli={to} size={14} />
          <b>{t("chatHandoffDivider", { to: agentName(to) })}</b>
          <time>{when}</time>
        </span>
      </div>
    );
  }
  const time = r.resetAt ? new Date(r.resetAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : null;
  const text = r.failed
    ? t("chatRotFailed", { from: r.from })
    : r.reason === "manual"
      ? t("chatRotManual", { to: r.to, from: r.from })
      : time
        ? t("chatRotLimit", { to: r.to, from: r.from, time })
        : t("chatRotLimitNoTime", { to: r.to, from: r.from });
  return (
    <div className="chat-rotation" role="separator">
      <span>{text}</span>
    </div>
  );
}

const END_SLOT = "\0end";
const TOP_SLOT = "\0top";

/** Per slot (the id of the group a divider sits before, or the top / end), the switches of `rotations`: each follows the turn of its `afterUser` message. Same pairing as the desktop's `dividerSlots`. */
export function rotationSlots(groups: { type: string; id: string; text?: string }[][], rotations: ChatRotation[], olderHas: boolean): Map<string, ChatRotation[]> {
  const slots = new Map<string, ChatRotation[]>();
  const add = (slot: string, r: ChatRotation) => slots.set(slot, [...(slots.get(slot) ?? []), r]);
  const users: number[] = [];
  groups.forEach((g, i) => g[0].type === "user" && users.push(i));
  const claimed = new Set<number>();
  // Newest first, so repeated texts (the auto-resume message) pair up from the end like they happened.
  for (const r of [...rotations].reverse()) {
    if (r.afterUser === undefined) {
      if (!olderHas) add(TOP_SLOT, r);
      continue;
    }
    let found = -1;
    for (let k = users.length - 1; k >= 0; k--) {
      if (!claimed.has(k) && (groups[users[k]][0].text ?? "").slice(0, 120) === r.afterUser) {
        found = k;
        break;
      }
    }
    if (found < 0) {
      // Its turn isn't in what is loaded: the end is the least wrong place.
      if (!olderHas) add(END_SLOT, r);
      continue;
    }
    claimed.add(found);
    const after = users[found + 1];
    add(after === undefined ? END_SLOT : groups[after][0].id, r);
  }
  for (const list of slots.values()) list.sort((a, b) => a.at - b.at);
  return slots;
}

export { END_SLOT, TOP_SLOT };
