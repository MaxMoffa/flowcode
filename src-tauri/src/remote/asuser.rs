//! Files of an account's home, touched as the account. The host process of a headless host with accounts has
//! the power to open anything (it holds CAP_DAC_OVERRIDE), so when it checked a path and then used it, the
//! account's own agent - which owns that home - could swap a folder for a link in between and have the host
//! write or delete outside it. So the host does not touch such files itself: it starts a copy of its own
//! executable (`flowcode --fs-op`) with the account's uid, hands it the operation as JSON on stdin and reads
//! the answer from stdout. The kernel then enforces the account's own permissions, links included.
//!
//! Plain data in and out: `answer` is tested without a process; `call` (Linux only) starts one.

use std::path::PathBuf;

use flowcode_remote_proto::FsRequest;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::explorer;

/// The hidden mode of the executable.
pub(crate) const ARGUMENT: &str = "--fs-op";

/// What the child does.
#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum Op {
    /// An explorer request (answered with the `FsResponse` as JSON). `config` is the app's config folder, which
    /// the explorer never lets a client change.
    Fs { request: FsRequest, config: Option<PathBuf> },
    /// One saved agent chat removed from the account's folders (answered with `null`).
    /// Credential files of the agents' folders (see `provider_auth_keys`): a private file written, a folder made
    /// private, a file removed (answered with whether it was there) or read (`null` when missing).
    WriteFile { path: PathBuf, bytes: Vec<u8> },
    EnsureDir { path: PathBuf },
    RemoveFile { path: PathBuf },
    ReadFile { path: PathBuf },
    HistoryDelete { dirs: crate::profiles::ProfileDirs, cli: String, session_id: String, wsl_distro: Option<String> },
}

fn execute(op: Op) -> Result<Value, String> {
    match op {
        Op::Fs { request, config } => {
            let response = explorer::run_for(request, config.as_deref(), None)?;
            serde_json::to_value(response).map_err(|e| e.to_string())
        }
        Op::WriteFile { path, bytes } => crate::provider_auth_keys::write_private_here(&path, &bytes).map(|()| Value::Null).map_err(|e| e.to_string()),
        Op::EnsureDir { path } => crate::provider_auth_keys::ensure_dir_here(&path).map(|()| Value::Null).map_err(|e| e.to_string()),
        Op::RemoveFile { path } => match std::fs::remove_file(path) {
            Ok(()) => Ok(Value::Bool(true)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Bool(false)),
            Err(e) => Err(e.to_string()),
        },
        Op::ReadFile { path } => match std::fs::read(path) {
            Ok(bytes) => serde_json::to_value(bytes).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
            Err(e) => Err(e.to_string()),
        },
        Op::HistoryDelete { dirs, cli, session_id, wsl_distro } => {
            crate::agents::delete_one(&dirs, &cli, &session_id, wsl_distro.as_deref())?;
            Ok(Value::Null)
        }
    }
}

/// The child's whole job: `input` (an `Op` as JSON) in, `{"ok": ..}` or `{"err": ".."}` out.
fn answer(input: &str) -> String {
    let result = serde_json::from_str::<Op>(input).map_err(|e| format!("bad request: {e}")).and_then(execute);
    match result {
        Ok(value) => serde_json::json!({ "ok": value }),
        Err(error) => serde_json::json!({ "err": error }),
    }
    .to_string()
}

/// Entry of the hidden mode (`flowcode --fs-op`): runs one `Op` read from stdin and exits. Nothing else of the
/// app starts. Without the argument it returns at once.
pub fn run_fs_op_if_requested() {
    use std::io::{Read, Write};
    if std::env::args().nth(1).as_deref() != Some(ARGUMENT) {
        return;
    }
    let mut input = String::new();
    let code = match std::io::stdin().read_to_string(&mut input) {
        Ok(_) => {
            let out = answer(&input);
            if std::io::stdout().write_all(out.as_bytes()).and_then(|()| std::io::stdout().flush()).is_ok() { 0 } else { 3 }
        }
        Err(_) => 2,
    };
    std::process::exit(code);
}

/// Runs `op` in a child that is the account `run_as`; what it answered.
#[cfg(unix)]
pub(crate) fn call(run_as: &crate::headless::RunAs, op: &Op) -> Result<Value, String> {
    use std::io::Write;
    use std::process::Stdio;
    let input = serde_json::to_vec(op).map_err(|e| e.to_string())?;
    let mut command = std::process::Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
    command.arg(ARGUMENT).current_dir("/");
    let mut command = crate::headless::confine::wrap_std(&command, run_as);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    // The child reads all of its input before it answers, so writing it whole cannot deadlock.
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let written = stdin.write_all(&input);
    drop(stdin);
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    written.map_err(|e| e.to_string())?;
    let reply: Value = serde_json::from_slice(&out.stdout).map_err(|_| "the file operation did not answer".to_string())?;
    match (reply.get("ok"), reply.get("err").and_then(Value::as_str)) {
        (_, Some(error)) => Err(error.to_string()),
        (Some(value), None) => Ok(value.clone()),
        _ => Err("the file operation did not answer".to_string()),
    }
}

/// `call`, where accounts exist at all (an error anywhere else).
pub(crate) fn call_as(run_as: &crate::headless::RunAs, op: &Op) -> Result<Value, String> {
    #[cfg(unix)]
    {
        call(run_as, op)
    }
    #[cfg(not(unix))]
    {
        let _ = (run_as, op);
        Err("accounts need a Linux host".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flowcode_remote_proto::FsResponse;

    #[test]
    fn the_child_answers_an_explorer_request_and_reports_its_errors() {
        let dir = std::env::temp_dir().join(format!("flowcode-asuser-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let shown = dir.canonicalize().unwrap().to_string_lossy().replace('\\', "/");
        let shown = shown.strip_prefix("//?/").unwrap_or(&shown).to_string();
        let ask = |request: FsRequest| serde_json::from_str::<Value>(&answer(&serde_json::to_string(&Op::Fs { request, config: None }).unwrap())).unwrap();

        let made = ask(FsRequest::Create { path: shown.clone(), name: "note.txt".into(), dir: false });
        let response: FsResponse = serde_json::from_value(made["ok"].clone()).unwrap();
        assert!(matches!(response, FsResponse::Done { .. }));
        assert!(dir.join("note.txt").is_file());
        // Created again: the error text comes back, not a panic.
        assert!(ask(FsRequest::Create { path: shown.clone(), name: "note.txt".into(), dir: false })["err"].is_string());
        let FsResponse::Done { .. } = serde_json::from_value(ask(FsRequest::Delete { path: format!("{shown}/note.txt") })["ok"].clone()).unwrap() else { panic!() };
        assert!(!dir.join("note.txt").exists());
        assert!(serde_json::from_str::<Value>(&answer("not json")).unwrap()["err"].is_string());
        let _ = std::fs::remove_dir_all(dir);
    }
}
