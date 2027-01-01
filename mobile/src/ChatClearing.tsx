import { ChatEmptyFrog } from "../../src/chat/ChatEmptyFrog";
import { useClearing } from "./chats";
import { t } from "./i18n";

/** Between a chat and the fresh one a `/clear` makes (or the same one reopened): the frog floats in its pond until the agent is up. */
export function ChatClearing() {
  const clearing = useClearing();
  const reopen = clearing?.reopen;
  return (
    <div className="chat-clearing" role="status">
      <ChatEmptyFrog starting />
      <p className="chat-clearing-label">{clearing?.resume ? t("opening", { name: clearing.resume.label }) : t(clearing?.handoff ? "chatHandingOff" : reopen ? "chatReopening" : "chatClearing")}</p>
    </div>
  );
}
