//! The host's shared agent install over the protocol: `agentversions` (everyone), `agentinstall` and `agentuninstall`
//! (administrators; `scope::check` decides). The work is `agent_updates`; this only carries requests and progress.
//! It runs as the host's own uid, outside any account's home (`tauri::async_runtime::spawn`, not `homectx::spawn`).

use super::*;

/// The most characters of an agent id a request may carry (the real ids are a few letters).
const MAX_AGENT_ID: usize = 32;

fn id_ok(request_id: &str) -> bool {
    !request_id.is_empty() && request_id.len() <= MAX_ID_BYTES
}

impl Conn {
    pub(super) fn agent_versions(&self, request_id: String, force: bool) {
        if !id_ok(&request_id) {
            return;
        }
        let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
        tauri::async_runtime::spawn(async move {
            let msg = versions_msg(app, request_id, force).await;
            let _ = out.send(msg).await;
        });
    }

    /// Installs / updates (`uninstall: false`) or removes an agent in the shared prefix, streaming `agentop` lines,
    /// then the final `agentop` and a fresh `agentversions`.
    pub(super) fn agent_op(&self, request_id: String, id: String, version: Option<String>, uninstall: bool) {
        if !id_ok(&request_id) {
            return;
        }
        let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
        if id.is_empty() || id.len() > MAX_AGENT_ID {
            let done = op_done(&request_id, &id, Err(tr("Agente non valido", "Invalid agent").to_string()));
            let _ = out.try_send(done);
            return;
        }
        tauri::async_runtime::spawn(async move {
            let result = {
                let (out, request_id, id, app) = (out.clone(), request_id.clone(), id.clone(), app.clone());
                crate::blocking(move || {
                    let mut on_line = |line: &str| {
                        let line = ServerMsg::AgentOp { request_id: request_id.clone(), id: id.clone(), done: false, ok: None, error: None, line: Some(line.to_string()) };
                        // A client that stopped reading loses lines, never the install.
                        let _ = out.try_send(line);
                    };
                    if uninstall { crate::agent_updates::shared_uninstall(&app, &id, &mut on_line) } else { crate::agent_updates::shared_install(&app, &id, version.as_deref(), &mut on_line) }
                })
                .await
            };
            let ok = result.is_ok();
            let _ = out.send(op_done(&request_id, &id, result.map(|_| ()))).await;
            if ok {
                // Whoever asked sees the new state without asking again.
                let _ = out.send(versions_msg(app, request_id, false).await).await;
            }
        });
    }
}

fn op_done(request_id: &str, id: &str, result: Result<(), String>) -> ServerMsg {
    let (ok, error) = match result {
        Ok(()) => (true, None),
        Err(e) => (false, Some(e)),
    };
    ServerMsg::AgentOp { request_id: request_id.to_string(), id: id.to_string(), done: true, ok: Some(ok), error, line: None }
}

async fn versions_msg(app: AppHandle, request_id: String, force: bool) -> ServerMsg {
    match crate::agent_updates::versions(app, force, None).await {
        Ok(report) => ServerMsg::AgentVersions {
            request_id,
            agents: report.agents.iter().filter_map(|a| serde_json::to_value(a).ok()).collect(),
            checked_at_ms: report.checked_at_ms,
            offline: report.offline,
            error: None,
        },
        Err(error) => ServerMsg::AgentVersions { request_id, agents: Vec::new(), checked_at_ms: 0, offline: false, error: Some(error) },
    }
}
