import { useI18n } from "../i18n";
import { useLinkMenu, useLinkTitle, useOpenLink } from "../terminal/useOpenLink";
import type { ChatItem } from "./chatModel";
import { waitDuration } from "./waitView";

type WaitEndItem = Extract<ChatItem, { type: "waitEnd" }>;

/** Marks where a CI run the chat waited on ended: one line with its outcome; the title opens the run. */
export function WaitMarker({ item }: { item: WaitEndItem }) {
  const { t } = useI18n();
  const open = useOpenLink();
  const menu = useLinkMenu();
  const linkTitle = useLinkTitle();
  const failed = item.state === "failed";
  const url = item.url;
  return (
    <div className={`chat-wait-marker${failed ? " is-failed" : ""}`} role="status">
      <span aria-hidden="true">{failed ? "✕" : "✓"}</span>
      {url ? (
        <a
          className="chat-link"
          href={url}
          title={linkTitle(url)}
          onClick={(e) => {
            e.preventDefault();
            open(e, url);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            menu(e, url);
          }}
        >
          {item.title}
        </a>
      ) : (
        <b>{item.title}</b>
      )}
      <span className="chat-wait-marker-time">{t(failed ? "chat.wait.failedAfter" : "chat.wait.done", { time: waitDuration(item.durationMs) })}</span>
    </div>
  );
}
