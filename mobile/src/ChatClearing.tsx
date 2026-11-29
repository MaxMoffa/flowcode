import { ChatEmptyFrog } from "../../src/chat/ChatEmptyFrog";
import { useClearing } from "./chats";
import { t } from "./i18n";

/** Between a chat and the fresh one a `/clear` makes (or the same one reopened): the frog floats in its pond until the agent is up. */
export function ChatClearing() {
  const reopen = useClearing()?.reopen;
  return (
    <div className="chat-clearing" role="status">
      <ChatEmptyFrog starting />
      <p className="chat-clearing-label">{t(reopen ? "chatReopening" : "chatClearing")}</p>
    </div>
  );
}
