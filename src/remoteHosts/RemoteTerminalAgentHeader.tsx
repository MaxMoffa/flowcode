import { useI18n } from "../i18n";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import { agentCliIcon } from "../plugins/icons";
import { basename } from "../lib/path";
import type { ChatStatus } from "../chat/chatTypes";
import type { Tab } from "../../shared/remote-types";
import { AgentHeader } from "../agentViews/AgentHeader";
import { CopyIcon, SessionMenuHead, StopIcon, ViewSwitch, viewIcon } from "../agentViews/SessionMenu";
import { useAgentViews, viewLabel } from "../agentViews/registry";
import "../agentViews/builtins";
import { RemoteContextPill } from "./RemoteContextPill";
import { sendToHost, useHost } from "./remoteHosts";

interface RemoteTerminalAgentHeaderProps {
  hostId: string;
  /** The terminal tab of another PC that runs the agent. */
  tab: Tab;
}

/** The chat's header on top of a terminal tab of another PC that runs an agent: the same header a local terminal with an agent gets
 * (see TerminalAgentHeader), acting on that PC through its own commands. */
export function RemoteTerminalAgentHeader({ hostId, tab }: RemoteTerminalAgentHeaderProps) {
  const { t, language } = useI18n();
  const host = useHost(hostId);
  const views = useAgentViews();
  const cli = tab.cli as AgentCli;
  const label = CLI_INFO[cli].label;
  const folder = basename(tab.cwd);
  // The CLI's own title leads with a status glyph ("✳ Claude Code", a braille spinner...): the header has its icon and status already.
  const name = tab.label.replace(/^[^\p{L}\p{N}]+/u, "").trim() || label;
  const subtitle = `${label} · ${folder} · ${host?.hostName ?? ""}`;
  const status: ChatStatus = tab.status === "busy" || tab.status === "waiting" ? tab.status : "idle";
  const working = status === "busy" || status === "waiting";
  // A chat view of the terminal needs the host to reopen terminals as chats; while it works, the terminal stays the view.
  const canChat = !!host?.caps.includes("terminalChat");
  const chatBlock = tab.status === "busy" ? t("agentViews.busy") : undefined;

  return (
    <AgentHeader
      icon={agentCliIcon(cli)}
      title={name}
      subtitle={subtitle}
      status={status}
      keepFocus
      extra={<RemoteContextPill hostId={hostId} ptyId={tab.ptyId} cli={cli} profile={tab.profile} label={tab.label} busy={working} />}
    >
      {(close) => {
        const act = (action: () => void) => {
          close();
          action();
        };
        return (
          <>
            <SessionMenuHead title={name} lines={[`${label} · ${folder}`, host?.hostName ?? ""]} path={tab.cwd} />
            <ViewSwitch
              label={t("agentViews.viewAs")}
              options={views
                .filter((view) => view.devices.includes("desktop") && (view.transport === "pty" || canChat))
                .map((view) => ({
                  id: view.id,
                  label: viewLabel(view, t, language),
                  icon: viewIcon(view),
                  checked: view.transport === "pty",
                  disabled: view.transport !== "pty" && !!chatBlock,
                  title: view.transport !== "pty" ? chatBlock : undefined,
                  onPick: () => (view.transport === "pty" ? close() : act(() => void sendToHost(hostId, { t: "terminalchat", ptyId: tab.ptyId }))),
                }))}
            />
            <div className="chat-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="chat-menu-item"
              disabled={!tab.sessionId}
              onClick={() => act(() => tab.sessionId && void navigator.clipboard.writeText(tab.sessionId).catch(() => {}))}
            >
              <CopyIcon />
              <span>{t("chat.menu.copyId")}</span>
            </button>
            <div className="chat-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="chat-menu-item is-danger"
              disabled={!working}
              onClick={() => act(() => void sendToHost(hostId, { t: "input", ptyId: tab.ptyId, data: "\x1b" }))}
            >
              <StopIcon />
              <span>{t("chat.menu.stop")}</span>
            </button>
          </>
        );
      }}
    </AgentHeader>
  );
}
