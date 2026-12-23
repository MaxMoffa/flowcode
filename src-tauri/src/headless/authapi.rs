//! The accounts' HTTP API of the headless host (`/auth/...`, JSON, camelCase, times in epoch milliseconds): who
//! is logged in, first-run setup, login and logout, the account's own password and profile, and - for an
//! administrator - the other accounts, every session, the code that links a desktop app to an account, and the
//! MCP server (`mcp::admin`).

use std::net::IpAddr;
use std::sync::Mutex;

use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue, SET_COOKIE, USER_AGENT};
use hyper::{Method, Request, Response, StatusCode};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::users::{Role, User, UserError, Users};
use super::web::{json as json_response, Body};
use super::mcp::admin::{self as mcp_admin, AdminError};
use super::{accounts, confine, sessions};
use crate::util::now_ms;

const MAX_BODY: usize = 64 * 1024;

/// Who a request is: an account, and the session it came with (none for the space key).
pub(super) struct Principal {
    pub user: User,
    pub session: Option<String>,
}

/// The account behind a request. A request the space key let through (`trusted`) is the first administrator.
pub(super) fn principal(headers: &HeaderMap, trusted: bool) -> Option<Principal> {
    let users = super::users::get()?;
    if trusted {
        return users.first_admin().map(|user| Principal { user, session: None });
    }
    let sessions = sessions::get()?;
    let info = sessions.lookup(sessions::token_of(headers)?, now_ms())?;
    let user = users.find(&info.user).filter(|u| !u.disabled)?;
    Some(Principal { user, session: Some(info.id) })
}

fn host_json(app: &AppHandle) -> Value {
    let short = app.try_state::<crate::remote::RemoteState>().and_then(|r| r.node_id()).map(|n| n.chars().take(8).collect::<String>()).unwrap_or_default();
    json!({ "name": super::host_name(), "shortId": short, "version": env!("CARGO_PKG_VERSION") })
}

pub(super) fn user_json(u: &User) -> Value {
    json!({
        "name": u.name,
        "display": u.display,
        "role": u.role.as_str(),
        "defaultAgent": u.default_agent,
        "mustChangePassword": u.must_change_password,
        "home": u.home().to_string_lossy(),
    })
}

fn error(status: StatusCode, code: &str) -> Response<Body> {
    json_response(status, json!({ "error": code }))
}

fn forbidden() -> Response<Body> {
    error(StatusCode::FORBIDDEN, "forbidden")
}

fn unauthorized() -> Response<Body> {
    error(StatusCode::UNAUTHORIZED, "unauthorized")
}

fn with_cookie(mut res: Response<Body>, cookie: &str) -> Response<Body> {
    if let Ok(value) = HeaderValue::from_str(cookie) {
        res.headers_mut().append(SET_COOKIE, value);
    }
    res
}

/// What a refused account change says (see the contract: `name`, `exists`, `weak`, `last-admin`, `self`).
fn user_error(e: &UserError) -> Response<Body> {
    match e {
        UserError::Name => error(StatusCode::BAD_REQUEST, "name"),
        UserError::Exists => error(StatusCode::CONFLICT, "exists"),
        UserError::NotFound => error(StatusCode::NOT_FOUND, "not-found"),
        UserError::Weak => error(StatusCode::BAD_REQUEST, "weak"),
        UserError::LastAdmin => error(StatusCode::BAD_REQUEST, "last-admin"),
        UserError::SelfAction => error(StatusCode::BAD_REQUEST, "self"),
        UserError::Io(message) => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "io", "message": message })),
    }
}

async fn body_json(req: Request<Incoming>) -> Result<Value, Response<Body>> {
    let bytes = match Limited::new(req.into_body(), MAX_BODY).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "too-large")),
    };
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_object).ok_or_else(|| error(StatusCode::BAD_REQUEST, "json"))
}

fn text<'a>(body: &'a Value, key: &str) -> &'a str {
    body.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// A default agent only when it is one Flowcode knows.
fn agent_of(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).filter(|a| crate::agents::registry::is_known(a)).map(str::to_string)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, Response<Body>> {
    tokio::task::spawn_blocking(f).await.map_err(|_| error(StatusCode::INTERNAL_SERVER_ERROR, "internal"))
}

/// Answers `/auth/...`. `same_origin`: the request passed the Origin guard (required to change anything); `trusted`:
/// the space key let it through.
pub(super) async fn handle(app: &AppHandle, req: Request<Incoming>, peer: IpAddr, same_origin: bool, trusted: bool) -> Response<Body> {
    let (Some(users), Some(sessions)) = (super::users::get(), sessions::get()) else {
        return error(StatusCode::NOT_FOUND, "no-accounts");
    };
    let method = req.method().clone();
    if method != Method::GET && !same_origin {
        return super::web::text(StatusCode::FORBIDDEN, "cross-site request refused");
    }
    let path = req.uri().path().trim_end_matches('/').to_string();
    let query = req.uri().query().map(super::web::parse_query).unwrap_or_default();
    let headers = req.headers().clone();
    let secure = sessions::is_https(&headers);
    let me = principal(&headers, trusted);
    let ip = sessions::client_ip(peer, &headers);
    let ua = headers.get(USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let segments: Vec<&str> = path.trim_start_matches("/auth").trim_start_matches('/').split('/').filter(|s| !s.is_empty()).collect();

    match (method.clone(), segments.as_slice()) {
        (Method::GET, ["me"]) => match me {
            Some(me) => json_response(StatusCode::OK, json!({ "user": user_json(&me.user), "host": host_json(app) })),
            None => json_response(StatusCode::UNAUTHORIZED, json!({ "setup": users.is_empty(), "host": host_json(app) })),
        },
        (Method::PATCH, ["me"]) => {
            let Some(me) = me else { return unauthorized() };
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let display = body.get("display").and_then(Value::as_str).map(str::to_string);
            let agent = body.get("defaultAgent").map(|v| agent_of(Some(v)));
            let name = me.user.name.clone();
            match blocking(move || accounts::set_display(&name, display.as_deref(), agent)).await {
                Ok(Ok(user)) => json_response(StatusCode::OK, user_json(&user)),
                Ok(Err(e)) => user_error(&e),
                Err(res) => res,
            }
        }
        (Method::POST, ["setup"]) => setup(app, users, sessions, req, &ip, &ua, secure).await,
        (Method::POST, ["login"]) => login(users, sessions, req, &ip, &ua, secure).await,
        (Method::POST, ["logout"]) => {
            if let Some(id) = me.as_ref().and_then(|m| m.session.clone()) {
                sessions.revoke(&id, now_ms());
            }
            with_cookie(json_response(StatusCode::OK, json!({ "ok": true })), &sessions::clear_cookie(secure))
        }
        (Method::POST, ["password"]) => {
            let Some(me) = me else { return unauthorized() };
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let (current, new) = (text(&body, "current").to_string(), text(&body, "new").to_string());
            let keys = [format!("user:{}", me.user.name)];
            if let Some(secs) = sessions.blocked(&keys, now_ms()) {
                return json_response(StatusCode::TOO_MANY_REQUESTS, json!({ "error": "rate", "retryAfterSecs": secs }));
            }
            let hash = me.user.password_hash.clone();
            let right = blocking(move || super::users::verify_password(&hash, &current)).await;
            match right {
                Ok(true) => {}
                Ok(false) => {
                    sessions.login_failed(&keys, now_ms());
                    return error(StatusCode::UNAUTHORIZED, "invalid");
                }
                Err(res) => return res,
            }
            if !super::users::strong_enough(&new) {
                return error(StatusCode::BAD_REQUEST, "weak");
            }
            let (name, keep) = (me.user.name.clone(), me.session.clone());
            match blocking(move || accounts::change_password(&name, &new, keep.as_deref())).await {
                Ok(Ok(())) => json_response(StatusCode::OK, json!({ "ok": true })),
                Ok(Err(e)) => user_error(&e),
                Err(res) => res,
            }
        }
        (Method::GET, ["users"]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            let list = users.snapshot().users;
            let rows = blocking(move || {
                list.iter()
                    .map(|u| {
                        json!({
                            "name": u.name,
                            "display": u.display,
                            "role": u.role.as_str(),
                            "disabled": u.disabled,
                            "lastLoginAt": u.last_login_at,
                            "createdAt": u.created_at,
                            "homeBytes": confine::home_bytes(u),
                            "online": sessions.online(&u.name),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .await;
            match rows {
                Ok(rows) => json_response(StatusCode::OK, Value::Array(rows)),
                Err(res) => res,
            }
        }
        (Method::POST, ["users"]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let (name, display) = (text(&body, "name").to_string(), text(&body, "display").to_string());
            let role = Role::parse(text(&body, "role")).unwrap_or(Role::User);
            match blocking(move || accounts::create(&name, &display, role, None, None)).await {
                Ok(Ok((_, temp))) => json_response(StatusCode::OK, json!({ "tempPassword": temp })),
                Ok(Err(e)) => user_error(&e),
                Err(res) => res,
            }
        }
        (Method::PATCH, ["users", name]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let (name, actor, app) = (name.to_string(), me.user.name.clone(), app.clone());
            let result = blocking(move || -> Result<Option<String>, UserError> {
                if users_find(&name).is_none() {
                    return Err(UserError::NotFound);
                }
                if let Some(role) = body.get("role").and_then(Value::as_str) {
                    accounts::set_role(&name, Role::parse(role).ok_or(UserError::Name)?, Some(&actor))?;
                }
                if let Some(display) = body.get("display").and_then(Value::as_str) {
                    accounts::set_display(&name, Some(display), None)?;
                }
                if let Some(disabled) = body.get("disabled").and_then(Value::as_bool) {
                    accounts::set_disabled(&app, &name, disabled, Some(&actor))?;
                }
                if body.get("resetPassword").and_then(Value::as_bool) == Some(true) {
                    return accounts::reset_password(&name).map(Some);
                }
                Ok(None)
            })
            .await;
            match result {
                Ok(Ok(Some(temp))) => json_response(StatusCode::OK, json!({ "tempPassword": temp })),
                Ok(Ok(None)) => json_response(StatusCode::OK, json!({})),
                Ok(Err(e)) => user_error(&e),
                Err(res) => res,
            }
        }
        (Method::DELETE, ["users", name]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            let delete_home = query.get("home").map(String::as_str) == Some("delete");
            let (name, actor, app) = (name.to_string(), me.user.name.clone(), app.clone());
            match blocking(move || accounts::delete(&app, &name, delete_home, Some(&actor))).await {
                Ok(Ok(())) => json_response(StatusCode::OK, json!({ "ok": true })),
                Ok(Err(e)) => user_error(&e),
                Err(res) => res,
            }
        }
        (Method::GET, ["sessions"]) => {
            let Some(me) = me else { return unauthorized() };
            let scope = (me.user.role != Role::Admin).then_some(me.user.name.as_str());
            let rows: Vec<Value> = sessions
                .list(scope)
                .into_iter()
                .map(|s| {
                    json!({
                        "id": s.id, "user": s.user, "ua": s.ua, "ip": s.ip,
                        "createdAt": s.created_at, "lastSeenAt": s.last_seen_at,
                        "current": me.session.as_deref() == Some(s.id.as_str()),
                    })
                })
                .collect();
            json_response(StatusCode::OK, Value::Array(rows))
        }
        (Method::DELETE, ["sessions", id]) => {
            let Some(me) = me else { return unauthorized() };
            let Some(info) = sessions.info(id) else { return error(StatusCode::NOT_FOUND, "not-found") };
            if info.user != me.user.name && me.user.role != Role::Admin {
                return forbidden();
            }
            sessions.revoke(id, now_ms());
            let res = json_response(StatusCode::OK, json!({ "ok": true }));
            if me.session.as_deref() == Some(id) {
                with_cookie(res, &sessions::clear_cookie(secure))
            } else {
                res
            }
        }
        (Method::GET, ["host"]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            let cfg = super::config::load(app);
            let t = &cfg.tools;
            json_response(
                StatusCode::OK,
                json!({
                    "name": super::host_name(),
                    "version": env!("CARGO_PKG_VERSION"),
                    "nameLocked": super::boot::host_name_locked(),
                    "permissions": if cfg.auto_permissions() { "auto" } else { "ask" },
                    "tools": {
                        "enabled": t.enabled, "open": t.open, "openAutoAllow": t.open_auto_allow, "call": t.call,
                        "delegate": t.delegate, "messages": t.messages, "browserControl": t.browser_control,
                        "delegateAgents": t.delegate_agents, "maxParallel": t.max_parallel,
                    },
                }),
            )
        }
        (Method::PATCH, ["host"]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let name = super::users::clean_display(text(&body, "name"), "");
            if name.is_empty() {
                return error(StatusCode::BAD_REQUEST, "name");
            }
            if super::boot::host_name_locked() {
                return error(StatusCode::CONFLICT, "locked");
            }
            match blocking(move || super::boot::save_first_run_name(&name)).await {
                Ok(Ok(())) => json_response(StatusCode::OK, json!({ "name": super::host_name() })),
                Ok(Err(message)) => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "io", "message": message })),
                Err(res) => res,
            }
        }
        (Method::POST, ["pair-desktop"]) => {
            let Some(me) = me else { return unauthorized() };
            let Some(remote) = app.try_state::<crate::remote::RemoteState>() else { return error(StatusCode::SERVICE_UNAVAILABLE, "remote-off") };
            match remote.pair_desktop(&me.user.name).await {
                Ok(pair) => json_response(StatusCode::OK, json!({ "ticket": pair.ticket, "code": pair.code, "expiresAt": pair.expires_at })),
                Err(message) => json_response(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "remote-off", "message": message })),
            }
        }
        (_, ["mcp", rest @ ..]) => {
            let Some(me) = me else { return unauthorized() };
            if me.user.role != Role::Admin {
                return forbidden();
            }
            mcp(app, &method, rest, req).await
        }
        _ => error(StatusCode::NOT_FOUND, "not-found"),
    }
}

/// `/auth/mcp...`, for an administrator. Revealing the token is a POST too, so the Origin guard covers it; no
/// answer here is cached (`json_response` says `no-store`).
async fn mcp(app: &AppHandle, method: &Method, segments: &[&str], req: Request<Incoming>) -> Response<Body> {
    match (method, segments) {
        (&Method::GET, []) => {
            let app = app.clone();
            mcp_answer(blocking(move || mcp_admin::status(&app)).await)
        }
        (&Method::PATCH, []) => {
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let Some(patch) = mcp_admin::parse_patch(&body) else { return error(StatusCode::BAD_REQUEST, "value") };
            let app = app.clone();
            mcp_answer(blocking(move || mcp_admin::apply(&app, &patch).and_then(|()| mcp_admin::status(&app))).await)
        }
        (&Method::POST, ["token"]) => {
            let body = match body_json(req).await {
                Ok(b) => b,
                Err(res) => return res,
            };
            let Some(action) = mcp_admin::parse_action(&body) else { return error(StatusCode::BAD_REQUEST, "value") };
            mcp_answer(blocking(move || mcp_admin::token(action).map(|token| json!({ "token": token }))).await)
        }
        (&Method::DELETE, ["sandboxes", id]) => mcp_answer(Ok(mcp_admin::destroy(app, id).await.map(|()| json!({ "ok": true })))),
        _ => error(StatusCode::NOT_FOUND, "not-found"),
    }
}

fn mcp_answer(result: Result<Result<Value, AdminError>, Response<Body>>) -> Response<Body> {
    match result {
        Ok(Ok(value)) => json_response(StatusCode::OK, value),
        Ok(Err(AdminError::Locked)) => error(StatusCode::CONFLICT, "locked"),
        Ok(Err(AdminError::Unknown)) => error(StatusCode::NOT_FOUND, "not-found"),
        Ok(Err(AdminError::NotRunning)) => error(StatusCode::SERVICE_UNAVAILABLE, "mcp-off"),
        Ok(Err(AdminError::Io(message))) => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "io", "message": message })),
        Err(res) => res,
    }
}

fn users_find(name: &str) -> Option<User> {
    super::users::get()?.find(name)
}

/// Serializes first-run setups: the check "no account yet" and the first account are one step.
static SETUP: Mutex<()> = Mutex::new(());

async fn setup(app: &AppHandle, users: &'static Users, sessions: &'static sessions::Sessions, req: Request<Incoming>, ip: &str, ua: &str, secure: bool) -> Response<Body> {
    if !users.is_empty() {
        return error(StatusCode::CONFLICT, "exists");
    }
    let body = match body_json(req).await {
        Ok(b) => b,
        Err(res) => return res,
    };
    let (name, display, password) = (text(&body, "name").to_string(), text(&body, "display").to_string(), text(&body, "password").to_string());
    let host_name = text(&body, "hostName").to_string();
    let agent = agent_of(body.get("defaultAgent"));
    if !super::users::valid_name(&name) {
        return error(StatusCode::BAD_REQUEST, "name");
    }
    if !super::users::strong_enough(&password) {
        return error(StatusCode::BAD_REQUEST, "weak");
    }
    let app2 = app.clone();
    let made = blocking(move || -> Result<User, UserError> {
        let _one_at_a_time = SETUP.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(store) = super::users::get() {
            if !store.is_empty() {
                return Err(UserError::Exists);
            }
        }
        let (user, _) = accounts::create(&name, &display, Role::Admin, Some(&password), agent)?;
        if !host_name.trim().is_empty() {
            let _ = super::boot::save_first_run_name(&host_name);
        }
        // What an older host kept is now this administrator's.
        if let Some(remote) = app2.try_state::<crate::remote::RemoteState>() {
            remote.assign_orphan_devices(&user.name);
        }
        if let Some(old_home) = crate::fs::user_home() {
            match confine::migrate_legacy(&user, &old_home) {
                Ok(done) if !done.is_empty() => println!("Flowcode headless: handed to {}: {}", user.name, done.join(", ")),
                Ok(_) => {}
                Err(e) => eprintln!("Flowcode headless: the files of the older host were not handed over: {e}"),
            }
        }
        Ok(user)
    })
    .await;
    let user = match made {
        Ok(Ok(user)) => user,
        Ok(Err(e)) => return user_error(&e),
        Err(res) => return res,
    };
    start_session(sessions, &user, ip, ua, secure)
}

fn start_session(sessions: &sessions::Sessions, user: &User, ip: &str, ua: &str, secure: bool) -> Response<Body> {
    match sessions.create(&user.name, ua, ip, now_ms()) {
        Ok((token, _)) => with_cookie(json_response(StatusCode::OK, json!({ "ok": true })), &sessions::session_cookie(&token, secure)),
        Err(message) => json_response(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "io", "message": message })),
    }
}

async fn login(users: &'static Users, sessions: &'static sessions::Sessions, req: Request<Incoming>, ip: &str, ua: &str, secure: bool) -> Response<Body> {
    let body = match body_json(req).await {
        Ok(b) => b,
        Err(res) => return res,
    };
    let (name, password) = (text(&body, "name").trim().to_string(), text(&body, "password").to_string());
    let keys = [format!("ip:{ip}"), format!("user:{name}")];
    if let Some(secs) = sessions.blocked(&keys, now_ms()) {
        return json_response(StatusCode::TOO_MANY_REQUESTS, json!({ "error": "rate", "retryAfterSecs": secs }));
    }
    let checked = {
        let name = name.clone();
        blocking(move || users.check_login(&name, &password)).await
    };
    match checked {
        Ok(Ok(user)) => {
            sessions.login_ok(&keys);
            accounts::touch_login(&user.name);
            start_session(sessions, &user, ip, ua, secure)
        }
        Ok(Err(super::users::LoginError::Disabled)) => {
            sessions.login_failed(&keys, now_ms());
            error(StatusCode::FORBIDDEN, "disabled")
        }
        Ok(Err(super::users::LoginError::Invalid)) => {
            sessions.login_failed(&keys, now_ms());
            error(StatusCode::UNAUTHORIZED, "invalid")
        }
        Err(res) => res,
    }
}
