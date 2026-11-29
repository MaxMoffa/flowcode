import { useEffect, useState } from "react";
import type { ChatItem } from "../../src/chat/chatModel";
import type { ChatPermissionOption } from "../../src/chat/chatTypes";
import { permissionDetail } from "../../src/chat/permissionDetail";
import { toolTitleText } from "../../src/chat/mcpToolLabel";
import { buzz } from "./haptics";
import { t } from "./i18n";
import { useRemoteSelector } from "./remote";

type Permission = Extract<ChatItem, { type: "permission" }>;

/** Deny on the left, Allow on the right under the thumb. */
const KIND_ORDER: ChatPermissionOption["kind"][] = ["reject_always", "reject_once", "allow_always", "allow_once"];

function label(option: ChatPermissionOption): string {
  switch (option.kind) {
    case "allow_once":
      return t("chatAllow");
    case "allow_always":
      return t("chatAllowAlways");
    case "reject_once":
      return t("chatDeny");
    case "reject_always":
      return t("chatDenyAlways");
    default:
      return option.name;
  }
}

/** The agent's open permission request as a card on the rail (warning dot), with big buttons mapped from the options it offered. Drawn by the app, never by a plugin view: nothing a view can send answers it. */
export function PermissionBar({ pending, onAnswer }: { pending: Permission[]; onAnswer: (requestId: string, optionId: string | null) => Promise<boolean> }) {
  const first = pending[0];
  /** The request just answered, until the desktop confirms it (the buttons stay put but dead). */
  const [answered, setAnswered] = useState<string | null>(null);
  useEffect(() => setAnswered(null), [first?.requestId]);
  // A dropped link loses the answer; the request is replayed once back, so it can be given again.
  const status = useRemoteSelector((s) => s.status);
  useEffect(() => {
    if (status !== "online") setAnswered(null);
  }, [status]);
  if (!first) return null;

  const options = [...first.options].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const where = permissionDetail(first.toolCall);
  const answer = (optionId: string) => {
    if (answered) return;
    buzz(options.find((o) => o.optionId === optionId)?.kind.startsWith("reject") ? "deny" : "ok");
    const requestId = first.requestId;
    setAnswered(requestId);
    // The answer never left the phone: the buttons come back so it can be given again.
    void onAnswer(requestId, optionId).then((ok) => {
      if (!ok) setAnswered((a) => (a === requestId ? null : a));
    });
  };
  return (
    <div className="chat-perm" role="group" aria-label={t("chatPermTitle")}>
      <i className="chat-dot is-warn" aria-hidden="true" />
      <div className="chat-perm-card">
        <div className="chat-perm-head">
          <span className="chat-perm-eyebrow">{t("chatPermTitle")}</span>
          {pending.length > 1 && <span className="chat-perm-more">{t("chatPermMore", { n: pending.length - 1 })}</span>}
        </div>
        <div className="chat-perm-title">{toolTitleText(first.toolCall, t("chatPermTitle"))}</div>
        {where && <div className="chat-perm-where mono">{where}</div>}
        <div className="chat-perm-options">
          {options.map((o) => (
            <button key={o.optionId} type="button" className={"chat-perm-btn" + (o.kind === "allow_once" ? " is-primary" : "")} disabled={answered !== null} onClick={() => answer(o.optionId)}>
              {label(o)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
