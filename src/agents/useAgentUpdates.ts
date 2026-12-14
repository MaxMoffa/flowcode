import { useEffect } from "react";
import {
  check, ensureReport, setAutoUpdate, setUpdateBadge, update, updateAll, updatable, updatesAvailable,
  useAgentActivity, useAgentUpdateSettings, useAgentUpdatesState,
} from "./agentUpdates";

/** The agents' versions and update runs, app-wide. */
export function useAgentUpdates() {
  const state = useAgentUpdatesState();
  const settings = useAgentUpdateSettings();
  const activity = useAgentActivity();
  useEffect(() => ensureReport(), []);
  return {
    ...state,
    ...settings,
    activity,
    available: updatesAvailable(state.report),
    pending: updatable(state.report, state.runs),
    check, update, updateAll, setAutoUpdate, setUpdateBadge,
  };
}

/** How many agents have an update waiting (shown on the Settings nav), 0 when the badge is off. */
export function useAgentUpdateBadge(): number {
  const { report } = useAgentUpdatesState();
  const { updateBadge } = useAgentUpdateSettings();
  return updateBadge ? updatesAvailable(report).length : 0;
}
