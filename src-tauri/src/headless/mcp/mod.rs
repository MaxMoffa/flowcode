//! An MCP server for other agents (headless host only): "streamable HTTP" with JSON responses, bearer-token
//! auth. `POST /mcp` takes JSON-RPC 2.0 (a message or a batch); there is no SSE stream, so `GET` is 405.
//! The tools are in `tools`; sandboxes and their files in `sandbox`; the chats they run in `tasks`.

mod sandbox;
mod tasks;
mod tools;

use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::Arc;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{HeaderValue, ALLOW, AUTHORIZATION, CONTENT_TYPE, WWW_AUTHENTICATE};
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use super::space::{self, Early, SpaceConfig};
use super::web::{self, Web};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const MAX_BODY: usize = 4 * 1024 * 1024;
const PROTOCOLS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];
const TOKEN_FILE: &str = "headless-mcp.token";

// ---- token -------------------------------------------------------------------------------------------------

fn new_token() -> Result<String, String> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// The bearer token: `FLOWCODE_MCP_HTTP_TOKEN`, else the one kept in `<config>/headless-mcp.token`, made on first use.
fn load_token(app: &AppHandle) -> Result<(String, Option<PathBuf>), String> {
    if let Some(token) = std::env::var("FLOWCODE_MCP_HTTP_TOKEN").ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
        return Ok((token, None));
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let path = dir.join(TOKEN_FILE);
    if let Some(token) = std::fs::read_to_string(&path).ok().map(|t| t.trim().to_string()).filter(|t| t.len() >= 32) {
        return Ok((token, Some(path)));
    }
    let token = new_token()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    write_private(&path, &token)?;
    Ok((token, Some(path)))
}

fn write_private(path: &std::path::Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())
}

/// Equality that takes as long for any content of the same length.
pub(super) fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        diff |= usize::from(a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0xff));
    }
    diff == 0
}

/// Whether an `Authorization` header value is `Bearer <token>`.
pub(super) fn authorized(header: Option<&str>, token: &str) -> bool {
    let Some(value) = header else { return false };
    let Some((scheme, given)) = value.trim().split_once(' ') else { return false };
    scheme.eq_ignore_ascii_case("bearer") && ct_eq(given.trim().as_bytes(), token.as_bytes())
}

// ---- JSON-RPC ----------------------------------------------------------------------------------------------

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// What a POST body comes to: the HTTP status, the JSON to answer with (none: an empty body), and whether it
/// opened a session.
struct Reply {
    status: StatusCode,
    body: Option<Value>,
    session: bool,
}

/// Answers one message; `None` for a notification (or a response from the client), which gets no answer.
async fn handle_message(app: Option<&AppHandle>, msg: &Value) -> Option<(Value, bool)> {
    let Some(obj) = msg.as_object().filter(|o| o.get("jsonrpc").and_then(Value::as_str) == Some("2.0")) else {
        return Some((rpc_error(Value::Null, -32600, "invalid request"), false));
    };
    let Some(method) = obj.get("method").and_then(Value::as_str) else { return None };
    let Some(id) = obj.get("id").filter(|id| id.is_string() || id.is_number()).cloned() else {
        return if obj.contains_key("id") { Some((rpc_error(Value::Null, -32600, "invalid request id"), false)) } else { None };
    };
    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    let answer = match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or_default();
            let version = PROTOCOLS.iter().find(|v| **v == asked).unwrap_or(&PROTOCOLS[0]);
            let result = json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "flowcode-host", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "Flowcode headless host. Create a sandbox, delegate a task to a coding agent in it, wait for the result with flowcode_get_task_result, read the files it produced, then destroy the sandbox."
            });
            return Some((rpc_result(id, result), true));
        }
        "ping" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(id, json!({ "tools": tools::definitions() })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else { return Some((rpc_error(id, -32602, "tools/call needs a tool `name`"), false)) };
            // The `flowcode_*` names, and the old ones as aliases.
            let Some(name) = tools::canonical(name) else {
                return Some((rpc_error(id, -32602, format!("unknown tool `{name}`")), false));
            };
            let args = params.get("arguments").cloned().filter(|a| !a.is_null()).unwrap_or_else(|| json!({}));
            let outcome = match app {
                Some(app) if args.is_object() => tools::call(app, name, &args).await,
                Some(_) => Err("`arguments` must be an object".to_string()),
                None => Err("the host is not ready".to_string()),
            };
            let (text, is_error) = match outcome {
                Ok(text) => (text, false),
                Err(message) => (message, true),
            };
            rpc_result(id, json!({ "content": [{ "type": "text", "text": text }], "isError": is_error }))
        }
        _ if method.starts_with("notifications/") => return None,
        _ => rpc_error(id, -32601, format!("method not found: {method}")),
    };
    Some((answer, false))
}

/// A POST body: one message or a batch.
async fn process(app: Option<&AppHandle>, body: &[u8]) -> Reply {
    let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
        return Reply { status: StatusCode::BAD_REQUEST, body: Some(rpc_error(Value::Null, -32700, "parse error")), session: false };
    };
    match parsed {
        Value::Array(messages) if messages.is_empty() => {
            Reply { status: StatusCode::BAD_REQUEST, body: Some(rpc_error(Value::Null, -32600, "empty batch")), session: false }
        }
        Value::Array(messages) => {
            let (mut answers, mut session) = (Vec::new(), false);
            for message in &messages {
                if let Some((answer, opened)) = handle_message(app, message).await {
                    answers.push(answer);
                    session |= opened;
                }
            }
            if answers.is_empty() {
                Reply { status: StatusCode::ACCEPTED, body: None, session }
            } else {
                Reply { status: StatusCode::OK, body: Some(Value::Array(answers)), session }
            }
        }
        message => match handle_message(app, &message).await {
            Some((answer, session)) => {
                let status = if answer["error"]["code"] == -32600 { StatusCode::BAD_REQUEST } else { StatusCode::OK };
                Reply { status, body: Some(answer), session }
            }
            None => Reply { status: StatusCode::ACCEPTED, body: None, session: false },
        },
    }
}

// ---- HTTP --------------------------------------------------------------------------------------------------

type Resp = Response<Full<Bytes>>;

fn plain(status: StatusCode, text: &'static str) -> Resp {
    let mut resp = Response::new(Full::new(Bytes::from_static(text.as_bytes())));
    *resp.status_mut() = status;
    resp
}

/// `/health` and the `/flow/*` contract come first (`space`, which also asks for the space key when there is
/// one); then `/mcp` is the MCP endpoint (bearer token); anything else is the web UI (`web.rs`), when it is on.
async fn route(app: AppHandle, token: Arc<String>, web: Arc<Web>, space: Arc<SpaceConfig>, peer: std::net::IpAddr, req: Request<Incoming>) -> Result<Response<web::Body>, Infallible> {
    match space::early(&space, &req) {
        Early::Respond(resp) => return Ok(resp),
        Early::Flow(call) => return Ok(space::answer(&app, call).await),
        Early::Pass => {}
    }
    if req.uri().path() != "/mcp" {
        // The space key as bearer is Flow's proof of who it is (its frame proxy sends no Origin that could pass).
        let bearer = space.key().is_some_and(|key| authorized(req.headers().get(AUTHORIZATION).and_then(|v| v.to_str().ok()), key));
        // Whatever got past the space gate (`space::early`) carried the key, as bearer or as the cookie it started.
        return Ok(web::handle(&web, &app, req, bearer, peer, space.has_key()).await);
    }
    let resp = route_mcp(app, token, req).await?;
    Ok(resp.map(|body| body.map_err(|never| match never {}).boxed_unsync()))
}

async fn route_mcp(app: AppHandle, token: Arc<String>, req: Request<Incoming>) -> Result<Resp, Infallible> {
    let header = req.headers().get(AUTHORIZATION).and_then(|v| v.to_str().ok());
    if !authorized(header, &token) {
        let mut resp = plain(StatusCode::UNAUTHORIZED, "unauthorized");
        resp.headers_mut().insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return Ok(resp);
    }
    if req.method() != Method::POST {
        let mut resp = plain(StatusCode::METHOD_NOT_ALLOWED, "this server answers POST only (no SSE stream)");
        resp.headers_mut().insert(ALLOW, HeaderValue::from_static("POST"));
        return Ok(resp);
    }
    let body = match Limited::new(req.into_body(), MAX_BODY).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return Ok(plain(StatusCode::PAYLOAD_TOO_LARGE, "body too large")),
    };
    let reply = process(Some(&app), &body).await;
    let mut resp = match reply.body {
        Some(json) => {
            let mut resp = Response::new(Full::new(Bytes::from(json.to_string())));
            resp.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            resp
        }
        None => Response::new(Full::new(Bytes::new())),
    };
    *resp.status_mut() = reply.status;
    if reply.session {
        if let Ok(id) = new_token() {
            if let Ok(value) = HeaderValue::from_str(&id[..32]) {
                resp.headers_mut().insert("mcp-session-id", value);
            }
        }
    }
    Ok(resp)
}

/// Starts the server and prints how to reach it. Ends only if it cannot start.
pub async fn serve(app: AppHandle) {
    let space = SpaceConfig::from_env();
    for warning in space.warnings() {
        eprintln!("Flowcode headless: {warning}");
    }
    // With a space key, that key is the bearer too (Flow's `auth: {type: "flow"}`): no token of our own, and
    // nothing secret to print.
    let (token, path) = match space.key() {
        Some(key) => (key.to_string(), None),
        None => match load_token(&app) {
            Ok(t) => t,
            Err(e) => return eprintln!("Flowcode headless: MCP server not started: {e}"),
        },
    };
    let addr = space.listen_addr(std::env::var("FLOWCODE_MCP_HTTP_ADDR").ok());
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => return eprintln!("Flowcode headless: MCP server not started: cannot listen on {addr}: {e}"),
    };
    let port = listener.local_addr().map_or(7777, |a| a.port());
    super::set_web_port(port);
    if space.has_key() {
        println!("Space: id {}, manifest http://{addr}/flow/manifest, MCP http://{addr}/mcp (bearer: the space key)", space::SPACE_ID);
    } else {
        println!("MCP: http://{addr}/mcp  token: {token}");
        println!("MCP: claude mcp add --transport http flowcode-host http://localhost:{port}/mcp --header \"Authorization: Bearer {token}\"");
        if let Some(path) = path {
            println!("MCP: the token is kept in {}", path.display());
        }
    }
    let web = Arc::new(Web::load(&app));
    if web.enabled {
        println!("Web UI: http://{addr}/");
        if !web.dir.is_dir() {
            eprintln!("Flowcode headless: the web UI build is missing in {} (set FLOWCODE_WEB_DIR)", web.dir.display());
        }
    }
    let (token, space) = (Arc::new(token), Arc::new(space));
    // Open connections at once: past this, new ones wait in the listener's backlog.
    let slots = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    loop {
        let Ok(permit) = Arc::clone(&slots).acquire_owned().await else { return };
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            continue;
        };
        let (app, token, web, space) = (app.clone(), Arc::clone(&token), Arc::clone(&web), Arc::clone(&space));
        tauri::async_runtime::spawn(async move {
            let _permit = permit;
            let service = service_fn(move |req| route(app.clone(), Arc::clone(&token), Arc::clone(&web), Arc::clone(&space), peer.ip(), req));
            let mut http = hyper::server::conn::http1::Builder::new();
            // A client that opens a socket and never finishes its request headers must not hold a slot.
            http.timer(hyper_util::rt::TokioTimer::new()).header_read_timeout(std::time::Duration::from_secs(10));
            // Upgrades: the web UI's WebSocket takes the connection over.
            let _ = http.serve_connection(TokioIo::new(stream), service).with_upgrades().await;
        });
    }
}

/// Most MCP HTTP connections served at once.
const MAX_CONNECTIONS: usize = 64;

#[cfg(test)]
mod tests {
    use super::*;

    fn run(body: &str) -> Reply {
        tauri::async_runtime::block_on(process(None, body.as_bytes()))
    }

    #[test]
    fn bearer_auth_is_exact() {
        assert!(authorized(Some("Bearer abc"), "abc"));
        assert!(authorized(Some("bearer  abc "), "abc"));
        assert!(!authorized(Some("Bearer abd"), "abc"));
        assert!(!authorized(Some("Bearer abcd"), "abc"));
        assert!(!authorized(Some("Bearer ab"), "abc"));
        assert!(!authorized(Some("Basic abc"), "abc"));
        assert!(!authorized(Some("abc"), "abc"));
        assert!(!authorized(None, "abc"));
        assert!(!authorized(Some("Bearer "), ""), "an empty token must never match");
    }

    #[test]
    fn tokens_are_random_hex() {
        let (a, b) = (new_token().unwrap(), new_token().unwrap());
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn initialize_echoes_a_supported_version() {
        let reply = run(r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#);
        assert!(reply.session && reply.status == StatusCode::OK);
        let body = reply.body.unwrap();
        assert_eq!(body["id"], 1);
        assert_eq!(body["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(body["result"]["serverInfo"]["name"], "flowcode-host");
        assert!(body["result"]["capabilities"]["tools"].is_object());
        let other = run(r#"{"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"1999-01-01"}}"#).body.unwrap();
        assert_eq!(other["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(other["id"], "a");
    }

    #[test]
    fn notifications_get_no_answer() {
        let reply = run(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert_eq!(reply.status, StatusCode::ACCEPTED);
        assert!(reply.body.is_none());
    }

    #[test]
    fn lists_tools_and_pings() {
        assert_eq!(run(r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#).body.unwrap()["result"], json!({}));
        let list = run(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#).body.unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 12);
    }

    #[test]
    fn tools_are_listed_by_their_new_names_and_called_by_either() {
        let list = run(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#).body.unwrap();
        let names: Vec<_> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect();
        assert!(names.iter().all(|n| n.starts_with("flowcode_")), "{names:?}");
        for name in ["flowcode_list_agents", "list_agents", "delegate_task", "flowcode_delegate_task"] {
            // Known to the server (no host to run on here: the call fails as a tool error, not as an unknown tool).
            let body = run(&format!(r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"{name}","arguments":{{}}}}}}"#)).body.unwrap();
            assert!(body.get("error").is_none(), "{name}: {body}");
            assert_eq!(body["result"]["isError"], true, "{name}");
        }
        let unknown = run(r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"flowcode_rm_rf"}}"#).body.unwrap();
        assert_eq!(unknown["error"]["code"], -32602);
    }

    #[test]
    fn batches_answer_requests_only() {
        let reply = run(r#"[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":2,"method":"nope"}]"#);
        let body = reply.body.unwrap();
        let answers = body.as_array().unwrap();
        assert_eq!(answers.len(), 2);
        assert_eq!(answers[0]["id"], 1);
        assert_eq!(answers[1]["error"]["code"], -32601);
        assert_eq!(run(r#"[{"jsonrpc":"2.0","method":"notifications/initialized"}]"#).status, StatusCode::ACCEPTED);
    }

    #[test]
    fn malformed_input_is_refused() {
        assert_eq!(run("{nope").body.unwrap()["error"]["code"], -32700);
        assert_eq!(run("[]").status, StatusCode::BAD_REQUEST);
        assert_eq!(run(r#"{"id":1,"method":"ping"}"#).body.unwrap()["error"]["code"], -32600);
        assert_eq!(run(r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}"#).body.unwrap()["error"]["code"], -32602);
        assert_eq!(run(r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"rm_rf"}}"#).body.unwrap()["error"]["code"], -32602);
    }
}
