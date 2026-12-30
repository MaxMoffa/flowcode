import type { ChatItem } from "../../src/chat/chatModel";
import { waitDuration } from "../../src/chat/waitView";
import { t } from "./i18n";

type WaitEndItem = Extract<ChatItem, { type: "waitEnd" }>;

/** Marks where a CI run the chat waited on ended: one line with its outcome; the title opens the run. */
export function ChatWaitMarker({ item, onLink }: { item: WaitEndItem; onLink: (url: string) => void }) {
  const failed = item.state === "failed";
  const url = item.url;
  return (
    <div className={`chat-wait-marker${failed ? " is-failed" : ""}`} role="status">
      <span aria-hidden="true">{failed ? "✕" : "✓"}</span>
      {url ? (
        <a
          className="chat-link"
          href={url}
          onClick={(e) => {
            e.preventDefault();
            onLink(url);
          }}
        >
          {item.title}
        </a>
      ) : (
        <b>{item.title}</b>
      )}
      <span className="chat-wait-marker-time">{t(failed ? "chatWaitFailedAfter" : "chatWaitDone", { time: waitDuration(item.durationMs) })}</span>
    </div>
  );
}
