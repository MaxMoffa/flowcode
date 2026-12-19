//! Flowcode as a space of Flow OS (`flow-os/docs/space-contract.md`): the headless host's HTTP server also
//! answers the contract - `/health`, `/flow/manifest`, `/flow/search`, `/flow/resolve` - and, once
//! `FLOW_SPACE_KEY` is set, asks for that key (bearer, or the session cookie of `/?key=`) on everything else.
//!
//! Without any `FLOW_*` variable nothing here changes how the host behaves: the same port, no login on the web
//! UI, the MCP token of `mcp`. The only additions are the two open endpoints, which hold no data.

mod auth;
mod items;
mod manifest;
mod resolve;
mod search;

use hyper::header::{HeaderValue, LOCATION, SET_COOKIE, WWW_AUTHENTICATE};
use hyper::{HeaderMap, Method, Request, Response, StatusCode};
use serde_json::json;
use tauri::AppHandle;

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
        let Some(_) = space.key() else {
            return Early::Respond(web::json(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "this host has no FLOW_SPACE_KEY: it does not answer Flow" })));
        };
        if let Some(refusal) = gate(space, req) {
            return Early::Respond(refusal);
        }
        if *method != Method::GET {
            return Early::Respond(web::json(StatusCode::METHOD_NOT_ALLOWED, json!({ "error": "GET only" })));
        }
        let params = web::parse_query(req.uri().query().unwrap_or_default());
        return Early::Flow(match flow_path {
            "search" => FlowCall::Search { query: params.get("q").cloned().unwrap_or_default(), limit: search::clamp_limit(params.get("limit").map(String::as_str)) },
            _ => FlowCall::Resolve { reference: params.get("ref").cloned().unwrap_or_default() },
        });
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
    match call {
        FlowCall::Search { query, limit } => web::json(StatusCode::OK, search::run(&items::collect(app).await, &query, limit)),
        FlowCall::Resolve { reference } => match resolve::parse_ref(&reference) {
            Some(id) => web::json(StatusCode::OK, resolve::run(&items::collect(app).await, &id)),
            None => web::json(StatusCode::BAD_REQUEST, json!({ "error": "`ref` must be an ItemRef of this space (`{\"space\":\"flowcode\",\"id\":...}`) or its id" })),
        },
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
        assert_eq!(status(get(&space, "/flow/cards", &[])), Some(StatusCode::NOT_FOUND));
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
        // Undeclared /flow paths are 404 even without the key.
        assert_eq!(status(get(&space, "/flow/needs", &[])), Some(StatusCode::NOT_FOUND));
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
}
