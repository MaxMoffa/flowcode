import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t, useI18n } from "../i18n";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { regionName } from "../remoteHosts/routeText";
import { Segmented, SettingRow, SettingsGroup, Switch } from "./SettingsControls";
import { relayAddress, relayErrorText } from "./relayText";
import type { RelayProbe, RemoteStatus } from "./remoteStatus";
import "./remote-access.css";

function Check({ warn, children }: { warn?: boolean; children: string }) {
  return (
    <div className={"relay-check" + (warn ? " is-warn" : "")}>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={warn ? "M12 4 2.8 20h18.4zM12 10v4M12 17h.01" : "m5 12.5 4.5 4.5L19 7.5"} />
      </svg>
      <span>{children}</span>
    </div>
  );
}

interface RelaySettingsProps {
  status: RemoteStatus;
  onStatus: (status: RemoteStatus) => void;
  refresh: () => void;
}

/** Which relay this PC uses (iroh's public ones or the user's own) and whether it can be found on the local network. */
export function RelaySettings({ status, onStatus, refresh }: RelaySettingsProps) {
  useI18n();
  const confirm = useConfirmDialog();
  const [editing, setEditing] = useState(false);
  const [link, setLink] = useState("");
  const [probe, setProbe] = useState<RelayProbe | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { relay, devices } = status;
  const ownSet = !!(relay.url || relay.next);
  const own = ownSet || editing;
  const onOff: [string, string] = [t("settings.on"), t("settings.off")];
  const homeRegion = relay.home ? regionName(relay.home) : null;

  /** Runs a command that answers with the new status; false when it failed. */
  async function apply(command: string, args?: Record<string, unknown>): Promise<boolean> {
    setError(null);
    setBusy(true);
    try {
      onStatus(await invoke<RemoteStatus>(command, args));
      return true;
    } catch (e) {
      setError(relayErrorText(e));
      refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }

  function editLink(value: string) {
    setLink(value);
    setProbe(null);
    setError(null);
  }

  function choose(value: "public" | "own") {
    if (value === "own") {
      setEditing(true);
      return;
    }
    setEditing(false);
    editLink("");
    if (ownSet || relay.unreadable) void apply("remote_relay_set", { link: null });
  }

  async function test() {
    setError(null);
    setProbe(null);
    setBusy(true);
    try {
      setProbe(await invoke<RelayProbe>("remote_relay_probe", { link: link.trim() }));
    } catch (e) {
      setError(relayErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function use() {
    if (!(await apply("remote_relay_set", { link: link.trim() }))) return;
    // The link carries the relay's token: it doesn't stay on screen.
    setLink("");
    setProbe(null);
  }

  async function switchNow() {
    const ok = await confirm({
      title: t("settings.remote.relay.switchTitle"),
      message: t("settings.remote.relay.switchMessage"),
      confirmLabel: t("settings.remote.relay.switchNow"),
      danger: true,
    });
    if (ok) void apply("remote_relay_switch_now");
  }

  return (
    <SettingsGroup title={t("settings.group.connection")}>
      <SettingRow
        id="remoteRelay"
        label={t("settings.remote.relay.label")}
        desc={
          <>
            {t("settings.remote.relay.desc")}
            {relay.url && !relay.onBackup && <span className="settings-row-status">{t("settings.remote.relay.inUse", { name: relayAddress(relay.url) })}</span>}
            {relay.next && <span className="settings-row-status">{t("settings.remote.relay.pending", { name: relayAddress(relay.next) })}</span>}
            {relay.onBackup && <span className="settings-row-status relay-warn">{t("settings.remote.relay.onBackup", { name: relayAddress(relay.url ?? "") })}</span>}
            {relay.unreadable && <span className="settings-row-status relay-error">{t("settings.remote.relay.unreadable")}</span>}
            {!own && error && <span className="settings-row-status relay-error">{error}</span>}
          </>
        }
      >
        <Segmented
          value={own ? "own" : "public"}
          options={[
            { value: "public", label: t("settings.remote.relay.public") },
            { value: "own", label: t("settings.remote.relay.own") },
          ]}
          onChange={choose}
          ariaLabel={t("settings.remote.relay.label")}
        />
      </SettingRow>
      {own && (
        <SettingRow id="remoteRelayLink" label={t("settings.remote.relay.link")} stacked>
          <div className="remote-access">
            <form
              className="relay-link"
              onSubmit={(e) => {
                e.preventDefault();
                if (link.trim() && !busy) void test();
              }}
            >
              <input
                className="settings-text-input relay-link-input"
                aria-label={t("settings.remote.relay.link")}
                placeholder="flowcode://relay?t=…"
                value={link}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => editLink(e.target.value)}
              />
              <button type="submit" className="settings-choice" disabled={busy || !link.trim()}>
                {t("settings.remote.relay.test")}
              </button>
              <button type="button" className="settings-choice" disabled={busy || !link.trim()} onClick={use}>
                {t("settings.remote.relay.use")}
              </button>
            </form>
            {probe && (
              <div className="relay-checks" role="status">
                <Check>{t("settings.remote.relay.answers", { host: probe.host, ms: probe.ms })}</Check>
                <Check>{t("settings.remote.relay.tokenOk")}</Check>
                <Check warn={!probe.udp}>{t(probe.udp ? "settings.remote.relay.udpOk" : "settings.remote.relay.udpClosed")}</Check>
              </div>
            )}
            {error && <span className="settings-field-hint is-error" role="alert">{error}</span>}
          </div>
        </SettingRow>
      )}
      {ownSet && (
        <SettingRow id="remoteRelayBackup" label={t("settings.remote.relay.backup")} desc={t("settings.remote.relay.backupDesc")}>
          <Switch checked={relay.backup} onChange={(on) => void apply("remote_relay_backup", { on })} label={t("settings.remote.relay.backup")} stateLabels={onOff} />
        </SettingRow>
      )}
      {relay.next && (
        <SettingRow
          id="remoteRelayDevices"
          label={t("settings.remote.relay.ready", { ready: relay.ready, total: devices.length })}
          desc={t("settings.remote.relay.switchDesc")}
          stacked
        >
          <div className="relay-checks">
            {devices.map((d) => (
              <Check key={d.id} warn={!d.relayReady}>
                {d.relayReady ? d.name : t("settings.remote.relay.deviceWaiting", { name: d.name })}
              </Check>
            ))}
          </div>
          <button type="button" className="settings-choice" disabled={busy} onClick={switchNow}>
            {t("settings.remote.relay.switchNow")}
          </button>
        </SettingRow>
      )}
      {!own && relay.home && (
        <SettingRow
          id="remoteRelayHome"
          label={t("settings.remote.relay.inUse", { name: homeRegion ? `iroh ${homeRegion}` : relayAddress(relay.home) })}
          desc={t("settings.remote.relay.publicDesc")}
        >
          {null}
        </SettingRow>
      )}
      <SettingRow id="remoteLan" label={t("settings.remote.lan.label")} desc={t("settings.remote.lan.desc")}>
        <Switch checked={status.lanDiscovery} onChange={(on) => void apply("remote_set_lan_discovery", { on })} label={t("settings.remote.lan.label")} stateLabels={onOff} />
      </SettingRow>
    </SettingsGroup>
  );
}
