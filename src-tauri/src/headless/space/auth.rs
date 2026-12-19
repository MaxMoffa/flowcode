//! Who may talk to a host that has a space key: Flow with `Authorization: Bearer <key>`, a browser with the
//! session cookie that `/?key=<key>` hands out once. Both are checked in constant time.

use hyper::header::{HeaderMap, AUTHORIZATION, COOKIE};
use hyper::Method;
use sha2::{Digest, Sha256};

use super::web;
use crate::headless::mcp::{authorized, ct_eq};

const COOKIE_NAME: &str = "flowcode_session";
/// A browser keeps the session a year; changing the key ends every session at once (see `session_token`).
const COOKIE_MAX_AGE: u64 = 365 * 24 * 3600;

pub(super) enum Verdict {
    Allow,
    /// The key was in the address of the front page: start a session, then land on `to` (no key in it).
    Start { to: String },
    Deny,
}

/// What the session cookie holds: a hash of the key, not the key, so a copy of the cookie (a proxy's log, a
/// browser profile) does not reveal what Flow sends as bearer. It follows the key: a new key ends old sessions.
pub(super) fn session_token(key: &str) -> String {
    let mut out = String::with_capacity(64);
    for b in Sha256::digest(format!("flowcode-session-v1:{key}").as_bytes()) {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// The `Set-Cookie` of a new session. `Secure` only behind HTTPS (a LAN host on plain HTTP must still work).
pub(super) fn session_cookie(key: &str, secure: bool) -> String {
    format!("{COOKIE_NAME}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={COOKIE_MAX_AGE}{}", session_token(key), if secure { "; Secure" } else { "" })
}

/// Whether the browser reached the host over HTTPS (through a reverse proxy that says so).
pub(super) fn is_https(headers: &HeaderMap) -> bool {
    headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').next().is_some_and(|p| p.trim().eq_ignore_ascii_case("https")))
}

fn cookie_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get_all(COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';')).find_map(|pair| {
        let (n, v) = pair.trim().split_once('=')?;
        (n == name).then_some(v.trim())
    })
}

/// Decides one request. The bearer is the key; the cookie is `session_token(key)`; `/?key=<key>` is the one way
/// to get the cookie. An empty key never matches anything.
pub(super) fn judge(key: &str, method: &Method, path: &str, query: Option<&str>, headers: &HeaderMap) -> Verdict {
    if key.is_empty() {
        return Verdict::Deny;
    }
    if authorized(headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()), key) {
        return Verdict::Allow;
    }
    if cookie_value(headers, COOKIE_NAME).is_some_and(|c| ct_eq(c.as_bytes(), session_token(key).as_bytes())) {
        return Verdict::Allow;
    }
    if *method == Method::GET && path == "/" {
        if let Some(to) = start_target(key, query) {
            return Verdict::Start { to };
        }
    }
    Verdict::Deny
}

/// Where `/?key=` goes after a right key: `/` with the query as it was, minus `key`. `None` for a wrong key.
fn start_target(key: &str, query: Option<&str>) -> Option<String> {
    let query = query?;
    let mut given = None;
    let mut rest: Vec<&str> = Vec::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name == "key" {
            given.get_or_insert_with(|| web::percent_decode(value, true));
        } else {
            rest.push(pair);
        }
    }
    let given = given?;
    ct_eq(given.as_bytes(), key.as_bytes()).then(|| if rest.is_empty() { "/".to_string() } else { format!("/?{}", rest.join("&")) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (name, value) in pairs {
            h.append(*name, HeaderValue::from_str(value).unwrap());
        }
        h
    }

    #[test]
    fn the_session_token_is_a_hash_that_follows_the_key() {
        let a = session_token("key-a");
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert!(!a.contains("key-a"));
        assert_eq!(a, session_token("key-a"));
        assert_ne!(a, session_token("key-b"));
    }

    #[test]
    fn cookies_are_read_by_exact_name() {
        let h = headers(&[("cookie", "xflowcode_session=bad; flowcode_session=good"), ("cookie", "other=1")]);
        assert_eq!(cookie_value(&h, COOKIE_NAME), Some("good"));
        assert_eq!(cookie_value(&headers(&[("cookie", "flowcode_session_x=1")]), COOKIE_NAME), None);
        assert_eq!(cookie_value(&HeaderMap::new(), COOKIE_NAME), None);
    }

    #[test]
    fn the_judge_accepts_the_bearer_or_the_cookie_and_nothing_else() {
        let get = Method::GET;
        let cookie = format!("{COOKIE_NAME}={}", session_token("k"));
        assert!(matches!(judge("k", &get, "/x", None, &headers(&[("authorization", "Bearer k")])), Verdict::Allow));
        assert!(matches!(judge("k", &get, "/x", None, &headers(&[("cookie", &cookie)])), Verdict::Allow));
        // The key itself is not a cookie value.
        assert!(matches!(judge("k", &get, "/x", None, &headers(&[("cookie", "flowcode_session=k")])), Verdict::Deny));
        assert!(matches!(judge("k", &get, "/x", None, &headers(&[("authorization", "Bearer kk")])), Verdict::Deny));
        assert!(matches!(judge("k", &get, "/x", None, &headers(&[("authorization", "Basic k")])), Verdict::Deny));
        assert!(matches!(judge("k", &get, "/x", None, &HeaderMap::new()), Verdict::Deny));
        assert!(matches!(judge("", &get, "/x", None, &headers(&[("authorization", "Bearer ")])), Verdict::Deny));
    }

    #[test]
    fn only_a_get_of_the_front_page_starts_a_session() {
        let none = HeaderMap::new();
        assert!(matches!(judge("k", &Method::GET, "/", Some("key=k"), &none), Verdict::Start { to } if to == "/"));
        assert!(matches!(judge("k", &Method::POST, "/", Some("key=k"), &none), Verdict::Deny));
        assert!(matches!(judge("k", &Method::GET, "/other", Some("key=k"), &none), Verdict::Deny));
        assert!(matches!(judge("k", &Method::GET, "/", Some("key=j"), &none), Verdict::Deny));
        assert!(matches!(judge("k", &Method::GET, "/", Some("keys=k"), &none), Verdict::Deny));
        // The first `key` counts; a second one cannot smuggle the right value in.
        assert!(matches!(judge("k", &Method::GET, "/", Some("key=j&key=k"), &none), Verdict::Deny));
        assert_eq!(start_target("k", Some("x=1&key=k&y=2")).as_deref(), Some("/?x=1&y=2"));
        assert_eq!(start_target("a b", Some("key=a%20b")).as_deref(), Some("/"));
        assert_eq!(start_target("k", None), None);
    }

    #[test]
    fn the_cookie_is_secure_only_behind_https() {
        assert!(!session_cookie("k", false).contains("Secure"));
        assert!(session_cookie("k", true).ends_with("; Secure"));
        assert!(is_https(&headers(&[("x-forwarded-proto", "https")])));
        assert!(is_https(&headers(&[("x-forwarded-proto", "HTTPS, http")])));
        assert!(!is_https(&headers(&[("x-forwarded-proto", "http")])));
        assert!(!is_https(&HeaderMap::new()));
    }
}
