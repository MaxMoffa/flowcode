import { useCallback, useEffect, useState } from "react";
import { useConfirmDialog } from "../../dialog/ConfirmDialogContext";
import { t, useI18n } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { useRelativeTime } from "../../newtab/useRelativeTime";
import { Segmented, SettingRow, SettingsGroup, Switch } from "../../settings/SettingsControls";
import { directUrl } from "../baseUrl";
import { AuthError, deleteSandbox, getMcp, mcpToken, patchMcp, type McpStatus } from "./authApi";
import "./account.css";

const MASK = "••••••••••••";

/** What can be copied with the token in it. */
type Snippet = "token" | "claude" | "json";

type Row = "enable" | "token" | "permissions" | "sandboxes" | Snippet;

const claudeCommand = (url: string, token: string) => `claude mcp add --transport http flowcode-host ${url} --header "Authorization: Bearer ${token}"`;

const jsonConfig = (url: string, token: string) =>
  JSON.stringify({ mcpServers: { "flowcode-host": { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);

/** Settings › Server: the MCP server other agents reach this host through - on/off, token, permissions, sandboxes. */
export function McpSettings() {
  useI18n();
  const relative = useRelativeTime();
  const confirm = useConfirmDialog();
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  // Kept here only: gone with the page.
  const [token, setToken] = useState<string | null>(null);
  /** Which text shows the real token: asked for, or left to copy by hand. */
  const [shown, setShown] = useState<Snippet | null>(null);
  const [copied, setCopied] = useState<Snippet | "address" | null>(null);
  const [problem, setProblem] = useState<{ row: Row | "address"; text: string } | null>(null);

  const load = useCallback(() => {
    setFailed(false);
    return getMcp().then(setStatus, () => setFailed(true));
  }, []);
  useEffect(() => void load(), [load]);

  if (!status) {
    if (!failed) return null;
    return (
      <SettingsGroup title={t("server.mcp.group")}>
        <SettingRow id="serverMcp" label={t("server.mcp.loadFailed")}>
          <button type="button" className="settings-choice" onClick={() => void load()}>
            {t("server.mcp.retry")}
          </button>
        </SettingRow>
      </SettingsGroup>
    );
  }

  const url = directUrl("mcp");

  const error = (row: Row | "address") =>
    problem?.row === row && (
      <span className="settings-field-hint is-error" role="alert">
        {problem.text}
      </span>
    );

  const refused = (row: Row) => (e: unknown) => {
    const code = e instanceof AuthError ? e.code : "";
    setProblem({ row, text: code === "locked" ? t("server.name.locked") : t("server.mcp.failed") });
  };

  /** Runs a change, then shows what the server says now, whatever happened. */
  async function change(row: Row, action: () => Promise<unknown>) {
    setBusy(true);
    setProblem(null);
    try {
      await action();
    } catch (e) {
      refused(row)(e);
    }
    await load();
    setBusy(false);
  }

  async function toggle(on: boolean) {
    if (!on) {
      // Counted now, not when the page was opened.
      const now = await getMcp().catch(() => status!);
      const running = now.sandboxes.reduce((n, s) => n + s.running, 0);
      if (running > 0 && !(await confirm({ title: t("server.mcp.off.title"), message: t("server.mcp.off.confirm", { n: running }), confirmLabel: t("server.mcp.off.button"), danger: true }))) return;
    }
    await change("enable", () => patchMcp({ enabled: on }));
  }

  async function fetchToken(row: Snippet): Promise<string | null> {
    if (token) return token;
    try {
      const done = await mcpToken("reveal");
      setToken(done.token);
      return done.token;
    } catch (e) {
      refused(row)(e);
      return null;
    }
  }

  async function show(row: Snippet) {
    setProblem(null);
    if (shown === row) return setShown(null);
    if (await fetchToken(row)) setShown(row);
  }

  async function copy(what: Snippet | "address") {
    setProblem(null);
    let text = url;
    if (what !== "address") {
      const value = await fetchToken(what);
      if (!value) return;
      text = what === "token" ? value : what === "claude" ? claudeCommand(url, value) : jsonConfig(url, value);
    }
    if (await copyText(text)) {
      setCopied(what);
      window.setTimeout(() => setCopied((c) => (c === what ? null : c)), 1500);
    } else {
      // The token is loaded and on screen: it can be selected, and the next click copies within its own gesture.
      if (what !== "address") setShown(what);
      setProblem({ row: what, text: t("server.mcp.copyByHand") });
    }
  }

  async function regenerate() {
    const ok = await confirm({ title: t("server.mcp.token.regenerateTitle"), message: t("server.mcp.token.regenerateConfirm"), confirmLabel: t("server.mcp.token.regenerate"), danger: true });
    if (!ok) return;
    await change("token", async () => setToken((await mcpToken("regenerate")).token));
  }

  async function remove(id: string) {
    const ok = await confirm({
      title: t("server.mcp.sandboxes.deleteTitle", { id }),
      message: t("server.mcp.sandboxes.deleteConfirm"),
      confirmLabel: t("server.mcp.sandboxes.delete"),
      danger: true,
    });
    if (ok) await change("sandboxes", () => deleteSandbox(id));
  }

  const copyButton = (what: Snippet | "address") => (
    <button type="button" className="settings-choice" onClick={() => void copy(what)}>
      {copied === what ? t("server.copied") : t("server.copy")}
    </button>
  );
  const masked = (row: Snippet) => (shown === row && token ? token : MASK);
  const space = status.tokenSource === "space";

  const snippet = (what: "claude" | "json", id: string, label: string, desc: string, text: string) => (
    <SettingRow id={id} label={label} desc={desc} stacked>
      <div className="account-snippet">
        <code className="account-secret-value is-wrap">{text}</code>
        {copyButton(what)}
      </div>
      {error(what)}
    </SettingRow>
  );

  return (
    <SettingsGroup title={t("server.mcp.group")} desc={t("server.mcp.desc")}>
      <SettingRow id="serverMcp" label={t("server.mcp.enable.label")} desc={status.locked ? t("server.mcp.enable.locked") : t("server.mcp.enable.desc")}>
        <div className="account-inline">
          {error("enable")}
          <Switch
            checked={status.enabled}
            disabled={status.locked || busy}
            label={t("server.mcp.enable.label")}
            stateLabels={[t("server.tools.on"), t("server.tools.off")]}
            onChange={(on) => void toggle(on)}
          />
        </div>
      </SettingRow>

      {status.enabled && (
        <>
          <SettingRow id="serverMcpAddress" label={t("server.mcp.address.label")} desc={t("server.mcp.address.desc")} stacked>
            <div className="account-snippet">
              <code className="account-secret-value is-wrap">{url}</code>
              {copyButton("address")}
            </div>
            {error("address")}
          </SettingRow>
          {space ? (
            <SettingRow id="serverMcpToken" label={t("server.mcp.token.label")} desc={t("server.mcp.token.space")}>
              {null}
            </SettingRow>
          ) : (
            <>
              <SettingRow id="serverMcpToken" label={t("server.mcp.token.label")} desc={status.tokenSource === "env" ? t("server.mcp.token.env") : t("server.mcp.token.desc")} stacked>
                <div className="account-snippet">
                  <code className="account-secret-value is-wrap">{masked("token")}</code>
                  <button type="button" className="settings-choice" onClick={() => void show("token")}>
                    {shown === "token" ? t("server.mcp.token.hide") : t("server.mcp.token.show")}
                  </button>
                  {copyButton("token")}
                  {status.tokenSource === "file" && (
                    <button type="button" className="settings-choice" disabled={busy} onClick={() => void regenerate()}>
                      {t("server.mcp.token.regenerate")}
                    </button>
                  )}
                </div>
                {error("token")}
              </SettingRow>
              {snippet("claude", "serverMcpClaude", t("server.mcp.claude.label"), t("server.mcp.claude.desc"), claudeCommand(url, masked("claude")))}
              {snippet("json", "serverMcpOther", t("server.mcp.other.label"), t("server.mcp.other.desc"), jsonConfig(url, masked("json")))}
            </>
          )}
          <p className="settings-row-desc account-note">{t("server.mcp.warning")}</p>
        </>
      )}

      <SettingRow id="serverPermissions" label={t("server.permissions.label")} desc={t("server.mcp.permissions.desc")}>
        <div className="account-inline">
          {error("permissions")}
          <Segmented
            value={status.permissions}
            ariaLabel={t("server.permissions.label")}
            options={[
              { value: "auto", label: t("server.mcp.permissions.auto") },
              { value: "ask", label: t("server.mcp.permissions.ask") },
            ]}
            onChange={(permissions) => void change("permissions", () => patchMcp({ permissions }))}
          />
        </div>
      </SettingRow>

      <SettingRow id="serverMcpSandboxes" label={t("server.mcp.sandboxes.label")} desc={t("server.mcp.sandboxes.desc")} stacked>
        {status.sandboxes.length === 0 && <span className="settings-field-hint">{t("server.mcp.sandboxes.none")}</span>}
        {error("sandboxes")}
      </SettingRow>
      {status.sandboxes.map((s) => (
        <div key={s.id} className="account-row">
          <div className="account-row-text">
            <div className="account-row-title">
              <b>{s.id}</b>
            </div>
            <div className="account-row-sub">
              {[s.createdAt ? relative(s.createdAt) : "", s.running > 0 ? t("server.mcp.sandboxes.running", { n: s.running }) : ""].filter(Boolean).join(" · ")}
            </div>
          </div>
          <button type="button" className="settings-choice" disabled={busy} onClick={() => void remove(s.id)}>
            {t("server.mcp.sandboxes.delete")}
          </button>
        </div>
      ))}
    </SettingsGroup>
  );
}
