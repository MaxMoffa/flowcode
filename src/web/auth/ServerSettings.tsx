import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { compareVersions } from "../../agents/agentUpdates";
import { t, useI18n } from "../../i18n";
import { SettingRow, SettingsGroup } from "../../settings/SettingsControls";
import { AuthError, getHost, patchHost, type HostInfoAdmin } from "./authApi";
import { getAuth, setAuth, useAuthUser } from "./authStore";
import "./account.css";

export const PULL_COMMAND = "docker compose pull && docker compose up -d";

interface ReleaseNote {
  version: string;
  prerelease: boolean;
}

/** The newest published (non-prerelease) version, from the same GitHub changelog the changelog page uses. */
async function latestRelease(): Promise<string | null> {
  const list = await invoke<ReleaseNote[]>("release_notes");
  return list.find((r) => !r.prerelease)?.version ?? null;
}

type Latest = { kind: "idle" } | { kind: "checking" } | { kind: "ok"; version: string | null } | { kind: "error" };

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="settings-choice"
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          },
          () => {},
        )
      }
    >
      {copied ? t("server.copied") : t("server.copy")}
    </button>
  );
}

const onOff = (on: boolean) => (on ? t("server.tools.on") : t("server.tools.off"));

/** Settings › Server (admin, Docker web build): machine name, version and update hint, the agent tools policy (read-only). */
export function ServerSettings() {
  useI18n();
  const user = useAuthUser();
  const [info, setInfo] = useState<HostInfoAdmin | null>(null);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState("");
  const [nameMsg, setNameMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [latest, setLatest] = useState<Latest>({ kind: "idle" });

  const check = useCallback(() => {
    setLatest({ kind: "checking" });
    latestRelease().then(
      (version) => setLatest({ kind: "ok", version }),
      () => setLatest({ kind: "error" }),
    );
  }, []);

  useEffect(() => {
    getHost().then(
      (h) => {
        setInfo(h);
        setName(h.name);
      },
      () => setFailed(true),
    );
    check();
  }, [check]);

  if (user?.role !== "admin") return null;

  async function saveName() {
    const value = name.trim();
    if (!info || !value || value === info.name) return;
    setNameMsg(null);
    try {
      const done = await patchHost(value);
      setInfo({ ...info, name: done.name });
      setName(done.name);
      const { user: u, host } = getAuth();
      setAuth(u, host ? { ...host, name: done.name } : host);
      setNameMsg({ ok: true, text: t("server.name.saved") });
    } catch (e) {
      setName(info.name);
      const code = e instanceof AuthError ? e.code : "";
      setNameMsg({ ok: false, text: code === "locked" ? t("server.name.locked") : t("server.name.failed") });
    }
  }

  if (failed) return <p className="settings-row-desc">{t("server.loadFailed")}</p>;
  if (!info) return null;

  const latestVersion = latest.kind === "ok" ? latest.version : null;
  const newer = !!latestVersion && !!info.version && compareVersions(latestVersion, info.version) > 0;
  const tools = info.tools;

  return (
    <>
      <SettingsGroup title={t("server.machine")}>
        <SettingRow id="serverName" label={t("server.name.label")} desc={info.nameLocked ? t("server.name.lockedDesc") : t("server.name.desc")}>
          <div className="account-inline">
            <input
              className="settings-text-input"
              value={name}
              maxLength={64}
              disabled={info.nameLocked}
              aria-label={t("server.name.label")}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => void saveName()}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
            {nameMsg && <span className="settings-field-hint">{nameMsg.text}</span>}
          </div>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title={t("server.version.group")}>
        <SettingRow id="serverVersion" label={t("server.version.label")} desc={t("server.version.desc")}>
          <b className="is-code">{info.version || "-"}</b>
        </SettingRow>
        <SettingRow
          id="serverUpdate"
          label={t("server.update.label")}
          desc={
            latest.kind === "checking"
              ? t("server.update.checking")
              : latest.kind === "error"
                ? t("server.update.error")
                : newer
                  ? t("server.update.available", { version: latestVersion ?? "" })
                  : t("server.update.upToDate")
          }
        >
          <button type="button" className="settings-choice" disabled={latest.kind === "checking"} onClick={check}>
            {t("server.update.check")}
          </button>
        </SettingRow>
        <SettingRow id="serverUpdateCmd" label={t("server.update.how")} desc={t("server.update.howDesc")} stacked>
          <div className="account-inline">
            <code className="is-code">{PULL_COMMAND}</code>
            <CopyButton text={PULL_COMMAND} />
          </div>
        </SettingRow>
      </SettingsGroup>

      <SettingsGroup title={t("server.tools.group")} desc={t("server.tools.desc")}>
        <SettingRow id="serverTools" label={t("server.tools.master")} desc={t("server.tools.masterDesc")}>
          <span>{onOff(tools.enabled)}</span>
        </SettingRow>
        {tools.enabled && (
          <>
            <SettingRow id="serverToolsOpen" label={t("server.tools.open")}>
              <span>{onOff(tools.open)}</span>
            </SettingRow>
            <SettingRow id="serverToolsCall" label={t("server.tools.call")}>
              <span>{onOff(tools.call)}</span>
            </SettingRow>
            <SettingRow id="serverToolsMessages" label={t("server.tools.messages")}>
              <span>{onOff(tools.messages)}</span>
            </SettingRow>
            <SettingRow id="serverToolsBrowser" label={t("server.tools.browser")}>
              <span>{onOff(tools.browserControl)}</span>
            </SettingRow>
            <SettingRow
              id="serverToolsDelegate"
              label={t("server.tools.delegate")}
              desc={tools.delegate ? t("server.tools.delegateDesc", { agents: tools.delegateAgents.join(", ") || "-", max: String(tools.maxParallel) }) : undefined}
            >
              <span>{onOff(tools.delegate)}</span>
            </SettingRow>
          </>
        )}
        <SettingRow id="serverPermissions" label={t("server.permissions.label")} desc={t("server.permissions.desc")}>
          <span>{info.permissions === "auto" ? t("server.permissions.auto") : t("server.permissions.ask")}</span>
        </SettingRow>
        <p className="settings-row-desc">{t("server.tools.fileHint")}</p>
      </SettingsGroup>
    </>
  );
}
