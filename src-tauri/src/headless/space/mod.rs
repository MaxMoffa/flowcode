//! Flowcode as a space of Flow OS (`flow-os/docs/space-contract.md`): the headless host's HTTP server also
//! answers the contract - `/health`, `/flow/manifest`, `/flow/search`, `/flow/resolve` - and, once
//! `FLOW_SPACE_KEY` is set, asks for that key (bearer, or the session cookie of `/?key=`) on everything else.
//!
//! Without any `FLOW_*` variable nothing here changes how the host behaves: the same port, no login on the web
//! UI, the MCP token of `mcp`. The only additions are the two open endpoints, which hold no data.

mod auth;
mod cards;
mod clock;
mod items;
mod live;
mod manifest;
mod needs;
mod redact;
mod resolve;
mod search;
mod signals;

use hyper::header::{HeaderValue, LOCATION, SET_COOKIE, WWW_AUTHENTICATE};
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use serde_json::json;
use tauri::{AppHandle, Manager};

use super::web::{self, Body};

/// The id of the space, stable forever (`[a-z0-9-]`).
pub(super) const SPACE_ID: &str = "flowcode";
/// Where a standalone host listens (the port it always had).
pub(super) const STANDALONE_PORT: u16 = 7777;
/// Where a space listens by default: the contract's range is 3030-3099, this one is Flowcode's.
pub(super) const SPACE_PORT: u16 = 3070;

/// What `FLOW_*` says, read once at start. Every field is optional: no variable at all is a standalone host.
#[derive(Debug, Default, Clone, PartialEq)]
pub(super) struct SpaceConfig {
    /// `FLOW_SPACE_KEY`: this space's key, issued by Flow. Its presence is what makes the host a space.
    key: Option<String>,
    /// `FLOW_PORT`.
    port: Option<u16>,
    /// A `FLOW_PORT` that is not a port number, kept to say so at start.
    invalid_port: Option<String>,
    /// `FLOW_NAME`: the name of the machine, shown as `node`.
    node: Option<String>,
    /// `FLOW_VERSION`: must equal what the manifest says (CI checks); the crate's version when unset.
    version: Option<String>,
    /// `FLOW_HOME_URL`: where Flow answers. Nothing calls it yet (no `session/verify`, no signals).
    #[allow(dead_code)]
    home_url: Option<String>,
    /// `FLOW_DATA`. Read but not used for paths yet: the host keeps its data where it always did, so an
    /// upgrade never loses any (moving it is a later, migrating step).
    #[allow(dead_code)]
    data: Option<String>,
    /// `FLOW_CONFIG`: same as `data`.
    #[allow(dead_code)]
    config: Option<String>,
    /// `FLOW_PUBLIC_URL`: the address a device reaches this host at directly (a tailnet name), for what cannot go
    /// through Flow's frame: previews of dev servers and chat files open there. Only an http(s) address counts.
    public_url: Option<String>,
}

impl SpaceConfig {
    pub(super) fn from_env() -> SpaceConfig {
        SpaceConfig::from_lookup(|name| std::env::var(name).ok())
    }

    /// `lookup` is the environment; a value that is empty after trimming counts as not set.
    pub(super) fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> SpaceConfig {
        let get = |name: &str| lookup(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let (port, invalid_port) = match get("FLOW_PORT") {
            Some(raw) => match raw.parse::<u16>().ok().filter(|p| *p != 0) {
                Some(port) => (Some(port), None),
                None => (None, Some(raw)),
            },
            None => (None, None),
        };
        SpaceConfig {
            key: get("FLOW_SPACE_KEY"),
            port,
            invalid_port,
            node: get("FLOW_NAME"),
            version: get("FLOW_VERSION"),
            home_url: get("FLOW_HOME_URL"),
            data: get("FLOW_DATA"),
            config: get("FLOW_CONFIG"),
            public_url: get("FLOW_PUBLIC_URL").filter(|u| u.starts_with("http://") || u.starts_with("https://")).map(|u| u.trim_end_matches('/').to_string()),
        }
    }

    /// Whether the key is set: the host then asks for it and answers as a space.
    pub(super) fn has_key(&self) -> bool {
        self.key.is_some()
    }

    /// The key, which is also the MCP bearer token while it is set.
    pub(super) fn key(&self) -> Option<&str> {
        self.key.as_deref()
    }

    /// `FLOW_PUBLIC_URL`, without a trailing slash.
    pub(super) fn public_url(&self) -> Option<&str> {
        self.public_url.as_deref()
    }

    /// The version the manifest and `/health` report.
    pub(super) fn version(&self) -> &str {
        self.version.as_deref().unwrap_or(env!("CARGO_PKG_VERSION"))
    }

    /// Where to listen. The new names win over the old `FLOWCODE_MCP_HTTP_ADDR` (`legacy_addr`); a space with
    /// no port of its own takes `SPACE_PORT`, a standalone host keeps 7777.
    pub(super) fn listen_addr(&self, legacy_addr: Option<String>) -> String {
        if let Some(port) = self.port {
            return format!("0.0.0.0:{port}");
        }
        if let Some(addr) = legacy_addr.map(|a| a.trim().to_string()).filter(|a| !a.is_empty()) {
            return addr;
        }
        format!("0.0.0.0:{}", if self.has_key() { SPACE_PORT } else { STANDALONE_PORT })
    }

    /// What to tell whoever reads the log about the environment: problems only, never a value that is secret.
    pub(super) fn warnings(&self) -> Vec<String> {
        self.invalid_port.iter().map(|p| format!("FLOW_PORT={p} is not a port number, ignored")).collect()
    }
}

/// What the router does with a request before the web UI and `/mcp` see it.
pub(super) enum Early {
    /// Answered here.
    Respond(Response<Body>),
    /// A `/flow/*` call that passed the gate; `answer` makes the response.
    Flow(FlowCall),
    /// Not for this module: carry on (the `/mcp` bearer check or the web UI follow).
    Pass,
}

pub(super) enum FlowCall {
    Search { query: String, limit: usize },
    Resolve { reference: String },
    Cards { widget: String, size: Option<String> },
    Signals,
    SignalCatalog,
    Needs,
    /// A button of a Need (`POST /flow/needs/<id>/<action>`).
    NeedAct { id: String, action: needs::Action },
}

/// The open endpoints, the `/flow/*` surface and the key gate, in that order. Pure: it reads the request's
/// head and decides, so the whole auth matrix is testable without a socket.
pub(super) fn early<B>(space: &SpaceConfig, req: &Request<B>) -> Early {
    let path = req.uri().path();
    let method = req.method();
    if path == "/health" || path == "/flow/manifest" {
        if !matches!(*method, Method::GET | Method::HEAD) {
            return Early::Respond(web::text(StatusCode::METHOD_NOT_ALLOWED, "GET only"));
        }
        let body = if path == "/health" { json!({ "ok": true, "version": space.version() }) } else { manifest::build(space) };
        return Early::Respond(web::json(StatusCode::OK, body));
    }
    if let Some(flow_path) = path.strip_prefix("/flow/") {
        // A path the manifest does not declare is 404 for everyone, key or not (check 2 of the contract).
        if !manifest::declared_path(flow_path) {
            return Early::Respond(web::json(StatusCode::NOT_FOUND, json!({ "error": "not found" })));
        }
        let Some(key) = space.key() else {
            return Early::Respond(web::json(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "this host has no FLOW_SPACE_KEY: it does not answer Flow" })));
        };
        if let Some(refusal) = gate(space, req) {
            return Early::Respond(refusal);
        }
        // What the answers must never show: the key (it is also the MCP bearer).
        redact::remember_key(key);
        let params = web::parse_query(req.uri().query().unwrap_or_default());
        let call = match flow_path {
            "search" => FlowCall::Search { query: params.get("q").cloned().unwrap_or_default(), limit: search::clamp_limit(params.get("limit").map(String::as_str)) },
            "resolve" => FlowCall::Resolve { reference: params.get("ref").cloned().unwrap_or_default() },
            "cards" => FlowCall::Cards { widget: params.get("widget").cloned().unwrap_or_default(), size: params.get("size").cloned() },
            "signals" => FlowCall::Signals,
            "signals/catalog" => FlowCall::SignalCatalog,
            "needs" => FlowCall::Needs,
            other => match needs::parse_action_path(other) {
                Some((id, action)) => FlowCall::NeedAct { id, action },
                None => return Early::Respond(web::json(StatusCode::NOT_FOUND, json!({ "error": "not found" }))),
            },
        };
        // Everything is read with GET; the buttons of a Need are the one thing Flow does with POST.
        let (wanted, allow) = if matches!(call, FlowCall::NeedAct { .. }) { (Method::POST, "POST only") } else { (Method::GET, "GET only") };
        if *method != wanted {
            return Early::Respond(web::json(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": allow })));
        }
        return Early::Flow(call);
    }
    // `/mcp` checks its own bearer (the same key); everything else is the web UI.
    if path != "/mcp" {
        if let Some(refusal) = gate(space, req) {
            return Early::Respond(refusal);
        }
    }
    Early::Pass
}

/// The refusal (or the cookie hand-out) for a request that does not carry the key; `None` lets it through,
/// always so on a host with no key.
fn gate<B>(space: &SpaceConfig, req: &Request<B>) -> Option<Response<Body>> {
    let key = space.key()?;
    match auth::judge(key, req.method(), req.uri().path(), req.uri().query(), req.headers()) {
        auth::Verdict::Allow => None,
        auth::Verdict::Start { to } => Some(start_session(key, &to, req.headers())),
        auth::Verdict::Deny => {
            let mut res = web::text(StatusCode::UNAUTHORIZED, "unauthorized: send the space key as a bearer token, or open /?key=<key> once in a browser");
            res.headers_mut().insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
            Some(res)
        }
    }
}

/// `/?key=<key>` was right: the cookie, and a redirect to the same page with the key gone from the address.
fn start_session(key: &str, to: &str, headers: &HeaderMap) -> Response<Body> {
    let mut res = web::text(StatusCode::SEE_OTHER, "");
    if let (Ok(cookie), Ok(to)) = (HeaderValue::from_str(&auth::session_cookie(key, auth::is_https(headers))), HeaderValue::from_str(to)) {
        res.headers_mut().insert(SET_COOKIE, cookie);
        res.headers_mut().insert(LOCATION, to);
    }
    // The key was in the address: nothing may carry it on to another site.
    res.headers_mut().insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    res
}

/// The response of a `/flow/*` call.
pub(super) async fn answer(app: &AppHandle, call: FlowCall) -> Response<Body> {
    let secrets = redact::known();
    match call {
        FlowCall::Search { query, limit } => web::json(StatusCode::OK, search::run(&items::collect(app).await, &query, limit)),
        FlowCall::Resolve { reference } => match resolve::parse_ref(&reference) {
            Some(id) => web::json(StatusCode::OK, resolve::run(&items::collect(app).await, &id)),
            None => web::json(StatusCode::BAD_REQUEST, json!({ "error": "`ref` must be an ItemRef of this space (`{\"space\":\"flowcode\",\"id\":...}`) or its id" })),
        },
        FlowCall::Cards { widget, size } => match cards::resolve(&widget, size.as_deref()) {
            Err(cards::Refusal::Unknown) => web::json(StatusCode::NOT_FOUND, json!({ "error": "no such widget" })),
            Err(cards::Refusal::BadRequest(why)) => web::json(StatusCode::BAD_REQUEST, json!({ "error": why })),
            Ok((widget, size)) => {
                let chats = live::chats(app);
                let recent = if widget.id == "recent-sessions" { live::recent_chats(app, cards::RECENT_MAX).await } else { Vec::new() };
                let usage = live::usage(app);
                let input = cards::Inputs { chats: &chats, recent: &recent, usage: &usage, now: crate::util::now_ms() };
                web::json(StatusCode::OK, cards::answer(widget, size, &input, &secrets))
            }
        },
        FlowCall::Signals => web::json(StatusCode::OK, signals::build(&live::chats(app), &secrets)),
        FlowCall::SignalCatalog => web::json(StatusCode::OK, signals::catalog()),
        FlowCall::Needs => web::json(StatusCode::OK, needs::build(&live::chats(app), &secrets)),
        FlowCall::NeedAct { id, action } => act(app, &id, action).await,
    }
}

/// A button of a Need: finds the request it names among the ones still waiting and answers it through
/// `ChatState::permission`, the call the chat's own permission card makes. Gone (answered in the chat, or the
/// agent ended) is 404; a request that offers no one-time allow cannot be allowed from here (409).
async fn act(app: &AppHandle, id: &str, action: needs::Action) -> Response<Body> {
    let chats = live::chats(app);
    let Some((chat, request)) = needs::find(&chats, id) else {
        return web::json(StatusCode::NOT_FOUND, json!({ "error": "it is no longer here" }));
    };
    let option = match needs::option_for(request, action) {
        Ok(option) => option,
        Err(why) => return web::json(StatusCode::CONFLICT, json!({ "error": why })),
    };
    let (chat_id, request_id) = (chat.watch.chat_id.clone(), request.request_id.clone());
    let app = app.clone();
    match crate::blocking(move || app.state::<crate::chat::ChatState>().permission(&chat_id, &request_id, option.as_deref())).await {
        Ok(()) => web::json(StatusCode::OK, json!({ "ok": true })),
        Err(e) if e.starts_with("unknown") => web::json(StatusCode::NOT_FOUND, json!({ "error": "it is no longer here" })),
        Err(e) => web::json(StatusCode::BAD_GATEWAY, json!({ "error": redact::clean(&e, 200, &redact::known()) })),
    }
}

/// The answer as plain JSON, for tests and for callers that have no `AppHandle`.
#[cfg(test)]
pub(super) fn body_json(res: Response<Body>) -> serde_json::Value {
    use http_body_util::BodyExt;
    let bytes = tauri::async_runtime::block_on(res.into_body().collect()).map(|c| c.to_bytes()).unwrap_or_default();
    serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> SpaceConfig {
        let owned: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        SpaceConfig::from_lookup(move |name| owned.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()))
    }

    fn get(space: &SpaceConfig, uri: &str, headers: &[(&str, &str)]) -> Early {
        let mut builder = Request::builder().method(Method::GET).uri(uri);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        early(space, &builder.body(()).unwrap())
    }

    fn status(early: Early) -> Option<StatusCode> {
        match early {
            Early::Respond(res) => Some(res.status()),
            _ => None,
        }
    }

    #[test]
    fn no_flow_variable_is_a_standalone_host() {
        let space = env(&[]);
        assert_eq!(space, SpaceConfig::default());
        assert!(!space.has_key());
        assert_eq!(space.listen_addr(None), "0.0.0.0:7777");
        assert_eq!(space.version(), env!("CARGO_PKG_VERSION"));
        // Blank values are not values.
        assert_eq!(env(&[("FLOW_SPACE_KEY", "  "), ("FLOW_PORT", ""), ("FLOW_NAME", "\t")]), SpaceConfig::default());
    }

    #[test]
    fn the_port_follows_the_key_and_the_new_names_win() {
        assert_eq!(env(&[("FLOW_SPACE_KEY", "k")]).listen_addr(None), "0.0.0.0:3070");
        assert_eq!(env(&[("FLOW_PORT", "3071")]).listen_addr(None), "0.0.0.0:3071");
        // The old address variable still works alone, and loses to FLOW_PORT.
        assert_eq!(env(&[]).listen_addr(Some("127.0.0.1:9000".into())), "127.0.0.1:9000");
        assert_eq!(env(&[("FLOW_SPACE_KEY", "k")]).listen_addr(Some("127.0.0.1:9000".into())), "127.0.0.1:9000");
        assert_eq!(env(&[("FLOW_PORT", "3071")]).listen_addr(Some("127.0.0.1:9000".into())), "0.0.0.0:3071");
        assert_eq!(env(&[]).listen_addr(Some("  ".into())), "0.0.0.0:7777");
        // A bad port is ignored, and said.
        let bad = env(&[("FLOW_PORT", "http")]);
        assert_eq!(bad.listen_addr(None), "0.0.0.0:7777");
        assert_eq!(bad.warnings().len(), 1);
        assert!(env(&[("FLOW_PORT", "0")]).warnings().len() == 1);
    }

    #[test]
    fn flow_version_and_node_come_from_the_environment() {
        let space = env(&[("FLOW_VERSION", " 9.9.9 "), ("FLOW_NAME", "nas")]);
        assert_eq!(space.version(), "9.9.9");
        assert_eq!(space.node.as_deref(), Some("nas"));
    }

    #[test]
    fn health_and_manifest_are_open_with_or_without_a_key() {
        for space in [env(&[]), env(&[("FLOW_SPACE_KEY", "secret")])] {
            for path in ["/health", "/flow/manifest"] {
                let Early::Respond(res) = get(&space, path, &[]) else { panic!("{path} not answered") };
                assert_eq!(res.status(), StatusCode::OK);
                let body = body_json(res);
                if path == "/health" {
                    assert_eq!(body, json!({ "ok": true, "version": env!("CARGO_PKG_VERSION") }));
                } else {
                    assert_eq!(body["id"], "flowcode");
                }
                // Nothing secret travels in an open answer.
                assert!(!body.to_string().contains("secret"));
            }
        }
        let post = Request::builder().method(Method::POST).uri("/health").body(()).unwrap();
        assert_eq!(status(early(&env(&[]), &post)), Some(StatusCode::METHOD_NOT_ALLOWED));
    }

    #[test]
    fn standalone_host_gates_nothing_but_does_not_answer_flow() {
        let space = env(&[]);
        for path in ["/", "/ws", "/upload", "/t/port/3000/", "/mcp", "/assets/app.js"] {
            assert!(matches!(get(&space, path, &[]), Early::Pass), "{path}");
        }
        // search/resolve need a key to be asked at all; unknown /flow paths are 404.
        assert_eq!(status(get(&space, "/flow/search?q=a", &[])), Some(StatusCode::SERVICE_UNAVAILABLE));
        assert_eq!(status(get(&space, "/flow/resolve?ref=x", &[])), Some(StatusCode::SERVICE_UNAVAILABLE));
        for path in ["/flow/cards?widget=agents-active", "/flow/signals", "/flow/signals/catalog", "/flow/needs"] {
            assert_eq!(status(get(&space, path, &[])), Some(StatusCode::SERVICE_UNAVAILABLE), "{path}");
        }
        assert_eq!(status(get(&space, "/flow/export", &[])), Some(StatusCode::NOT_FOUND));
    }

    #[test]
    fn with_a_key_everything_else_asks_for_it() {
        let space = env(&[("FLOW_SPACE_KEY", "s3cret-key")]);
        let bearer = [("authorization", "Bearer s3cret-key")];
        let wrong = [("authorization", "Bearer s3cret-kez")];
        for path in ["/", "/ws", "/upload", "/t/port/3000/", "/assets/app.js", "/some/route"] {
            assert_eq!(status(get(&space, path, &[])), Some(StatusCode::UNAUTHORIZED), "{path} without");
            assert_eq!(status(get(&space, path, &wrong)), Some(StatusCode::UNAUTHORIZED), "{path} wrong");
            assert!(matches!(get(&space, path, &bearer), Early::Pass), "{path} with");
        }
        // `/mcp` is left to its own bearer check (the same key).
        assert!(matches!(get(&space, "/mcp", &[]), Early::Pass));
        for path in ["/flow/search?q=a", "/flow/resolve?ref=x"] {
            assert_eq!(status(get(&space, path, &[])), Some(StatusCode::UNAUTHORIZED), "{path}");
            assert!(matches!(get(&space, path, &bearer), Early::Flow(_)), "{path}");
        }
        for path in ["/flow/cards?widget=agents-active", "/flow/signals", "/flow/signals/catalog", "/flow/needs"] {
            assert_eq!(status(get(&space, path, &[])), Some(StatusCode::UNAUTHORIZED), "{path}");
            assert!(matches!(get(&space, path, &bearer), Early::Flow(_)), "{path}");
            assert!(matches!(get(&space, path, &wrong), Early::Respond(_)), "{path}");
        }
        // Undeclared /flow paths are 404 even without the key.
        assert_eq!(status(get(&space, "/flow/export", &[])), Some(StatusCode::NOT_FOUND));
        assert_eq!(status(get(&space, "/flow/needs/x", &[])), Some(StatusCode::NOT_FOUND));
        assert_eq!(status(get(&space, "/flow/", &[])), Some(StatusCode::NOT_FOUND));
        // Auth answers carry the scheme, and say nothing of the key.
        let Early::Respond(res) = get(&space, "/", &[]) else { panic!() };
        assert_eq!(res.headers()[WWW_AUTHENTICATE], "Bearer");
        assert!(res.headers().get(SET_COOKIE).is_none());
    }

    #[test]
    fn the_key_in_the_address_opens_a_cookie_session_once() {
        let space = env(&[("FLOW_SPACE_KEY", "s3cret-key")]);
        let Early::Respond(res) = get(&space, "/?key=s3cret-key", &[]) else { panic!() };
        assert_eq!(res.status(), StatusCode::SEE_OTHER);
        // The address the browser lands on has no key in it.
        assert_eq!(res.headers()[LOCATION], "/");
        assert_eq!(res.headers()["referrer-policy"], "no-referrer");
        let cookie = res.headers()[SET_COOKIE].to_str().unwrap().to_string();
        assert!(cookie.contains("HttpOnly") && cookie.contains("SameSite=Lax") && cookie.contains("Path=/"));
        assert!(!cookie.contains("s3cret-key"), "the cookie must not hold the key itself");
        assert!(!cookie.contains("Secure"));
        // With the cookie, the UI and its socket open; without it or with another, not.
        let pair = cookie.split(';').next().unwrap().to_string();
        for path in ["/", "/ws", "/upload", "/assets/app.js"] {
            assert!(matches!(get(&space, path, &[("cookie", &format!("a=b; {pair}"))]), Early::Pass), "{path}");
        }
        assert_eq!(status(get(&space, "/", &[("cookie", "flowcode_session=nope")])), Some(StatusCode::UNAUTHORIZED));
        // The cookie opens the UI, not the contract surface of Flow... which takes a bearer; a cookie is
        // still the key's proof, so it passes too (a browser can reach search for debugging).
        assert!(matches!(get(&space, "/flow/search?q=a", &[("cookie", &pair)]), Early::Flow(_)));
        // The cookie of another key is no good.
        let other = env(&[("FLOW_SPACE_KEY", "another-key")]);
        assert_eq!(status(get(&other, "/", &[("cookie", &pair)])), Some(StatusCode::UNAUTHORIZED));
    }

    #[test]
    fn the_address_key_is_checked_and_other_parameters_survive() {
        let space = env(&[("FLOW_SPACE_KEY", "s3cret-key")]);
        assert_eq!(status(get(&space, "/?key=wrong", &[])), Some(StatusCode::UNAUTHORIZED));
        assert_eq!(status(get(&space, "/?key=", &[])), Some(StatusCode::UNAUTHORIZED));
        // Only the front page takes it, not a deeper path or an API.
        assert_eq!(status(get(&space, "/ws?key=s3cret-key", &[])), Some(StatusCode::UNAUTHORIZED));
        assert_eq!(status(get(&space, "/x?key=s3cret-key", &[])), Some(StatusCode::UNAUTHORIZED));
        let Early::Respond(res) = get(&space, "/?a=1&key=s3cret-key&b=two%20words", &[("x-forwarded-proto", "https")]) else { panic!() };
        assert_eq!(res.headers()[LOCATION], "/?a=1&b=two%20words");
        assert!(res.headers()[SET_COOKIE].to_str().unwrap().contains("Secure"));
    }

    #[test]
    fn flow_calls_carry_their_parameters() {
        let space = env(&[("FLOW_SPACE_KEY", "k")]);
        let auth = [("authorization", "Bearer k")];
        match get(&space, "/flow/search?q=caf%C3%A9+bar&limit=3&near=flowcode", &auth) {
            Early::Flow(FlowCall::Search { query, limit }) => assert_eq!((query.as_str(), limit), ("café bar", 3)),
            _ => panic!("not a search"),
        }
        match get(&space, "/flow/search", &auth) {
            Early::Flow(FlowCall::Search { query, limit }) => assert_eq!((query.as_str(), limit), ("", 20)),
            _ => panic!("not a search"),
        }
        match get(&space, "/flow/resolve?ref=chat%3Aclaude%3Aabc", &auth) {
            Early::Flow(FlowCall::Resolve { reference }) => assert_eq!(reference, "chat:claude:abc"),
            _ => panic!("not a resolve"),
        }
        let post = Request::builder().method(Method::POST).uri("/flow/search").header("authorization", "Bearer k").body(()).unwrap();
        assert_eq!(status(early(&space, &post)), Some(StatusCode::METHOD_NOT_ALLOWED));
    }

    fn post(space: &SpaceConfig, uri: &str, headers: &[(&str, &str)]) -> Early {
        let mut builder = Request::builder().method(Method::POST).uri(uri);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        early(space, &builder.body(()).unwrap())
    }

    #[test]
    fn the_new_calls_carry_their_parameters() {
        let space = env(&[("FLOW_SPACE_KEY", "k")]);
        let auth = [("authorization", "Bearer k")];
        match get(&space, "/flow/cards?widget=recent-sessions&size=m&account=x", &auth) {
            Early::Flow(FlowCall::Cards { widget, size }) => assert_eq!((widget.as_str(), size.as_deref()), ("recent-sessions", Some("m"))),
            _ => panic!("not cards"),
        }
        assert!(matches!(get(&space, "/flow/cards", &auth), Early::Flow(FlowCall::Cards { .. })));
        assert!(matches!(get(&space, "/flow/signals", &auth), Early::Flow(FlowCall::Signals)));
        assert!(matches!(get(&space, "/flow/signals/catalog", &auth), Early::Flow(FlowCall::SignalCatalog)));
        assert!(matches!(get(&space, "/flow/needs", &auth), Early::Flow(FlowCall::Needs)));
    }

    #[test]
    fn the_buttons_of_a_need_are_posts_behind_the_key() {
        let space = env(&[("FLOW_SPACE_KEY", "k")]);
        let auth = [("authorization", "Bearer k")];
        let path = "/flow/needs/perm-0123456789abcdef/allow";
        match post(&space, path, &auth) {
            Early::Flow(FlowCall::NeedAct { id, action }) => assert_eq!((id.as_str(), action), ("perm-0123456789abcdef", needs::Action::Allow)),
            _ => panic!("not an action"),
        }
        assert!(matches!(post(&space, "/flow/needs/x/deny", &auth), Early::Flow(FlowCall::NeedAct { action: needs::Action::Deny, .. })));
        // No key, or a wrong one: never reaches the chat.
        assert_eq!(status(post(&space, path, &[])), Some(StatusCode::UNAUTHORIZED));
        assert_eq!(status(post(&space, path, &[("authorization", "Bearer nope")])), Some(StatusCode::UNAUTHORIZED));
        // A GET does not press a button, and a POST does not read a list.
        assert_eq!(status(get(&space, path, &auth)), Some(StatusCode::METHOD_NOT_ALLOWED));
        for list in ["/flow/needs", "/flow/signals", "/flow/cards", "/flow/search", "/flow/signals/catalog"] {
            assert_eq!(status(post(&space, list, &auth)), Some(StatusCode::METHOD_NOT_ALLOWED), "{list}");
        }
        // Not the shape of an action: 404 for everyone, key or not.
        for bad in ["/flow/needs/x/maybe", "/flow/needs/x", "/flow/needs/x/allow/y", "/flow/needs//allow"] {
            assert_eq!(status(post(&space, bad, &auth)), Some(StatusCode::NOT_FOUND), "{bad}");
            assert_eq!(status(post(&space, bad, &[])), Some(StatusCode::NOT_FOUND), "{bad}");
        }
        // A standalone host does not answer them either.
        assert_eq!(status(post(&env(&[]), path, &[])), Some(StatusCode::SERVICE_UNAVAILABLE));
    }

    /// 2.7: nothing secret leaves in the manifest, cards, signals, needs or catalog, whatever an agent wrote.
    #[test]
    fn no_secret_leaves_in_any_answer() {
        use crate::chat::{CallNote, ChatStatus, ErrorNote};
        use live::fake::{chat, permission};
        use serde_json::Value;

        let key = "s3cret-space-key-0f9e8d7c";
        let mcp_token = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
        let api_key = "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv1234567890";
        let github = "ghp_16C7e42F292c6912E7710c838347Ae178B4a";
        let bearer = "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig";
        let leaks = [key, mcp_token, api_key, github, "eyJhbGciOiJIUzI1NiJ9"];

        let space = env(&[("FLOW_SPACE_KEY", key), ("FLOW_NAME", "nas"), ("FLOW_VERSION", "1.2.3"), ("FLOW_PUBLIC_URL", "https://nas.example.ts.net")]);
        let secrets = [key];

        // Chats whose every free-text field carries a secret: titles, folders, messages, errors, usage labels.
        let mut waiting = chat("c1", "claude", &format!("/home/me/{api_key}/proj"), ChatStatus::Waiting);
        waiting.watch.permissions = vec![permission(1, &format!("curl -H 'Authorization: {bearer}' --key {key} https://x?token={github}"), &["allow_once", "reject_once"])];
        let mut calling = chat("c2", "codex", "/w/b", ChatStatus::Idle);
        calling.watch.call = Some(CallNote { message: format!("Use {api_key} then {mcp_token}"), reason: "question".into(), at: 2000 });
        let mut failed = chat("c3", "opencode", "/w/c", ChatStatus::Idle);
        failed.watch.error = Some(ErrorNote { message: format!("401 for {bearer} and {github}"), limit: false, at: 3000 });
        let mut limited = chat("c4", "claude", "/w/d", ChatStatus::Idle);
        limited.watch.error = Some(ErrorNote { message: format!("limit, key {key}"), limit: true, at: 4000 });
        let chats = vec![waiting, calling, failed, limited];
        let saved = vec![items::Item {
            kind: items::Kind::Chat,
            id: "chat:claude:s1".into(),
            title: format!("Fix {api_key}"),
            detail: None,
            route: "/chat/claude/s1".into(),
            extra: vec![format!("/w/{mcp_token}"), "claude".into()],
            at: 1,
        }];
        let usage = vec![flowcode_remote_proto::UsageItem {
            plugin_id: "claude".into(),
            label: format!("Claude {api_key}"),
            profile: None,
            profile_name: None,
            profile_color: None,
            metrics: vec![flowcode_remote_proto::UsageMetric { kind: "session".into(), label: None, percent: Some(0.5), resets: Some(format!("resets with {github}")), command: None, period: None, cost: None, tokens: None, sessions: None }],
        }];
        let input = cards::Inputs { chats: &chats, recent: &saved, usage: &usage, now: 1_700_000_000_000 };

        let mut bodies: Vec<(String, Value)> = vec![
            ("manifest".into(), manifest::build(&space)),
            ("signals".into(), signals::build(&chats, &secrets)),
            ("catalog".into(), signals::catalog()),
            ("needs".into(), needs::build(&chats, &secrets)),
        ];
        for widget in cards::WIDGETS {
            bodies.push((format!("card {}", widget.id), cards::answer(widget, widget.sizes[0], &input, &secrets)));
        }
        for (name, body) in &bodies {
            let text = body.to_string();
            for leak in leaks {
                assert!(!text.contains(leak), "{name} leaks {leak}: {text}");
            }
        }
        // The cleaning left the useful words and hid only the secrets.
        let body = |name: &str| bodies.iter().find(|(n, _)| n == name).unwrap().1.to_string();
        assert!(body("needs").contains("[hidden]") && body("needs").contains("curl"));
        assert_eq!(bodies.iter().find(|(n, _)| n == "signals").unwrap().1["signals"].as_array().unwrap().len(), 4);
        // Keys and endpoints carry hashes, never an id of the agent's.
        assert!(!body("signals").contains(":c2") && !body("needs").contains("/c1/"));
    }
}
