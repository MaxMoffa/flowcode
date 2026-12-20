//! Browser sessions of the headless host: a random token in the `flowcode_user` cookie, of which only the SHA-256
//! is kept (`sessions.json` beside `users.json`), plus the sockets each session has open - so that ending a
//! session, or turning an account off, hangs up on them. The login limiter lives here too.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use hyper::header::{HeaderMap, COOKIE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;

use super::users::write_private;

pub const COOKIE_NAME: &str = "flowcode_user";
/// A session that was not used for this long is gone (it slides with use).
const SESSION_TTL_MS: u64 = 30 * 24 * 3600 * 1000;
const COOKIE_MAX_AGE: u64 = 30 * 24 * 3600;
/// Use of a session is written down at most this often.
const SAVE_EVERY_MS: u64 = 60_000;
const MAX_SESSIONS: usize = 512;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Stored {
    id: String,
    token_hash: String,
    user: String,
    ua: String,
    ip: String,
    created_at: u64,
    last_seen_at: u64,
}

/// What a session shows of itself (never its token).
#[derive(Clone, Debug, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    pub user: String,
    pub ua: String,
    pub ip: String,
    pub created_at: u64,
    pub last_seen_at: u64,
}

impl From<&Stored> for SessionInfo {
    fn from(s: &Stored) -> Self {
        SessionInfo { id: s.id.clone(), user: s.user.clone(), ua: s.ua.clone(), ip: s.ip.clone(), created_at: s.created_at, last_seen_at: s.last_seen_at }
    }
}

struct SocketEntry {
    session: Option<String>,
    user: String,
    stop: Arc<Notify>,
}

pub struct Sessions {
    path: Option<PathBuf>,
    list: Mutex<Vec<Stored>>,
    saved_at: Mutex<u64>,
    sockets: Mutex<HashMap<u64, SocketEntry>>,
    next_socket: AtomicU64,
    limiter: Mutex<Limiter>,
}

static SESSIONS: OnceLock<Sessions> = OnceLock::new();

/// Opens the sessions of this process, kept in `path`.
pub fn init(path: PathBuf) -> &'static Sessions {
    SESSIONS.get_or_init(|| Sessions::open(Some(path)))
}

pub fn get() -> Option<&'static Sessions> {
    SESSIONS.get()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_hex(n: usize) -> Result<String, String> {
    let mut buf = vec![0u8; n];
    getrandom::fill(&mut buf).map_err(|e| e.to_string())?;
    Ok(hex(&buf))
}

fn hash_token(token: &str) -> String {
    hex(&Sha256::digest(format!("flowcode-user-session-v1:{token}").as_bytes()))
}

impl Sessions {
    /// A store on `path` (`None`: memory only, for tests).
    pub fn open(path: Option<PathBuf>) -> Sessions {
        let list = path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|text| serde_json::from_str::<Vec<Stored>>(&text).ok())
            .unwrap_or_default();
        Sessions {
            path,
            list: Mutex::new(list),
            saved_at: Mutex::new(0),
            sockets: Mutex::new(HashMap::new()),
            next_socket: AtomicU64::new(1),
            limiter: Mutex::new(Limiter::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Stored>> {
        self.list.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(&self, list: &[Stored], now: u64) {
        *self.saved_at.lock().unwrap_or_else(|e| e.into_inner()) = now;
        let Some(path) = &self.path else { return };
        match serde_json::to_vec(list) {
            Ok(bytes) => {
                if let Err(e) = write_private(path, &bytes) {
                    eprintln!("headless: sessions not saved: {e}");
                }
            }
            Err(e) => eprintln!("headless: sessions not saved: {e}"),
        }
    }

    /// A new session of `user`: its cookie token, and what it shows of itself.
    pub fn create(&self, user: &str, ua: &str, ip: &str, now: u64) -> Result<(String, SessionInfo), String> {
        let token = random_hex(32)?;
        let stored = Stored {
            id: random_hex(8)?,
            token_hash: hash_token(&token),
            user: user.to_string(),
            ua: ua.chars().filter(|c| !c.is_control()).take(200).collect(),
            ip: ip.chars().take(64).collect(),
            created_at: now,
            last_seen_at: now,
        };
        let info = SessionInfo::from(&stored);
        let mut list = self.lock();
        list.retain(|s| now.saturating_sub(s.last_seen_at) < SESSION_TTL_MS);
        // Past the cap the least recently used go.
        while list.len() >= MAX_SESSIONS {
            let Some(oldest) = list.iter().enumerate().min_by_key(|(_, s)| s.last_seen_at).map(|(i, _)| i) else { break };
            list.remove(oldest);
        }
        list.push(stored);
        self.save(&list, now);
        Ok((token, info))
    }

    /// The session a cookie token belongs to, if it is alive; using it keeps it alive.
    pub fn lookup(&self, token: &str, now: u64) -> Option<SessionInfo> {
        if token.is_empty() || token.len() > 128 {
            return None;
        }
        let wanted = hash_token(token);
        let mut list = self.lock();
        let mut found = None;
        // Every entry is compared, so the time does not say how far down the match was.
        for (i, s) in list.iter().enumerate() {
            if super::mcp::ct_eq(s.token_hash.as_bytes(), wanted.as_bytes()) {
                found = Some(i);
            }
        }
        let i = found?;
        if now.saturating_sub(list[i].last_seen_at) >= SESSION_TTL_MS {
            list.remove(i);
            self.save(&list, now);
            return None;
        }
        list[i].last_seen_at = now;
        let info = SessionInfo::from(&list[i]);
        if now.saturating_sub(*self.saved_at.lock().unwrap_or_else(|e| e.into_inner())) >= SAVE_EVERY_MS {
            self.save(&list, now);
        }
        Some(info)
    }

    /// Sessions of `user` (`None`: every user's), most recently used first.
    pub fn list(&self, user: Option<&str>) -> Vec<SessionInfo> {
        let mut out: Vec<SessionInfo> = self.lock().iter().filter(|s| user.is_none_or(|u| s.user == u)).map(SessionInfo::from).collect();
        out.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));
        out
    }

    pub fn info(&self, id: &str) -> Option<SessionInfo> {
        self.lock().iter().find(|s| s.id == id).map(SessionInfo::from)
    }

    /// Ends one session and hangs up on its sockets; the user it was.
    pub fn revoke(&self, id: &str, now: u64) -> Option<String> {
        let user = {
            let mut list = self.lock();
            let at = list.iter().position(|s| s.id == id)?;
            let user = list.remove(at).user;
            self.save(&list, now);
            user
        };
        self.hang_up(|e| e.session.as_deref() == Some(id));
        Some(user)
    }

    /// Ends every session of `user` - and every socket, whatever carried it (a device on the desktop app too).
    pub fn revoke_user(&self, user: &str, now: u64) {
        {
            let mut list = self.lock();
            let before = list.len();
            list.retain(|s| s.user != user);
            if list.len() != before {
                self.save(&list, now);
            }
        }
        self.hang_up(|e| e.user == user);
    }

    /// Sessions that outlive their account (a user deleted while the host was off) are dropped at start.
    pub fn retain_users(&self, keep: impl Fn(&str) -> bool, now: u64) {
        let mut list = self.lock();
        let before = list.len();
        list.retain(|s| keep(&s.user));
        if list.len() != before {
            self.save(&list, now);
        }
    }

    fn hang_up(&self, matches: impl Fn(&SocketEntry) -> bool) {
        for entry in self.sockets.lock().unwrap_or_else(|e| e.into_inner()).values() {
            if matches(entry) {
                entry.stop.notify_one();
            }
        }
    }

    /// Notes an open socket (or a device's link) of `user`; dropping the guard forgets it. `stop` is woken to end it.
    pub fn register_socket(&'static self, session: Option<String>, user: &str, stop: Arc<Notify>) -> SocketGuard {
        let id = self.next_socket.fetch_add(1, Ordering::Relaxed);
        self.sockets.lock().unwrap_or_else(|e| e.into_inner()).insert(id, SocketEntry { session, user: user.to_string(), stop });
        SocketGuard { sessions: self, id }
    }

    /// Whether `user` has a socket open right now.
    pub fn online(&self, user: &str) -> bool {
        self.sockets.lock().unwrap_or_else(|e| e.into_inner()).values().any(|e| e.user == user)
    }

    /// Seconds to wait before another login with these keys (`ip:..`, `user:..`), or `None`.
    pub fn blocked(&self, keys: &[String], now: u64) -> Option<u64> {
        self.limiter.lock().unwrap_or_else(|e| e.into_inner()).blocked(keys, now)
    }

    pub fn login_failed(&self, keys: &[String], now: u64) {
        let mut limiter = self.limiter.lock().unwrap_or_else(|e| e.into_inner());
        for key in keys {
            limiter.failed(key, now);
        }
    }

    pub fn login_ok(&self, keys: &[String]) {
        let mut limiter = self.limiter.lock().unwrap_or_else(|e| e.into_inner());
        for key in keys {
            limiter.succeeded(key);
        }
    }
}

pub struct SocketGuard {
    sessions: &'static Sessions,
    id: u64,
}

impl Drop for SocketGuard {
    fn drop(&mut self) {
        self.sessions.sockets.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
    }
}

// ---- the login limiter -----------------------------------------------------------------------------------

/// Wrong logins within this window count...
const FAIL_WINDOW_MS: u64 = 60_000;
/// ...and this many of them block the key...
const MAX_FAILURES: u32 = 5;
/// ...for this long. The same shape as the pairing limiter (`remote/auth.rs`).
const BLOCK_MS: u64 = 60_000;
const LIMITER_KEYS: usize = 2048;

#[derive(Default)]
pub struct Limiter {
    /// key -> (failures in the window, window start, blocked until)
    keys: HashMap<String, (u32, u64, u64)>,
}

impl Limiter {
    /// How long the longest block among `keys` has still to run, in seconds (at least 1).
    pub fn blocked(&self, keys: &[String], now: u64) -> Option<u64> {
        keys.iter()
            .filter_map(|k| self.keys.get(k))
            .filter(|(_, _, until)| now < *until)
            .map(|(_, _, until)| (*until - now).div_ceil(1000).max(1))
            .max()
    }

    pub fn failed(&mut self, key: &str, now: u64) {
        if self.keys.len() >= LIMITER_KEYS {
            self.keys.retain(|_, (_, start, until)| now < *until || now.saturating_sub(*start) < FAIL_WINDOW_MS);
            if self.keys.len() >= LIMITER_KEYS {
                self.keys.clear();
            }
        }
        let entry = self.keys.entry(key.to_string()).or_insert((0, now, 0));
        if now.saturating_sub(entry.1) >= FAIL_WINDOW_MS {
            *entry = (0, now, entry.2);
        }
        entry.0 += 1;
        if entry.0 >= MAX_FAILURES {
            entry.2 = now + BLOCK_MS;
            entry.0 = 0;
        }
    }

    pub fn succeeded(&mut self, key: &str) {
        self.keys.remove(key);
    }
}

// ---- cookies ---------------------------------------------------------------------------------------------

/// The `Set-Cookie` of a session. `Secure` only behind HTTPS (a LAN host on plain HTTP must still work).
pub fn session_cookie(token: &str, secure: bool) -> String {
    format!("{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={COOKIE_MAX_AGE}{}", if secure { "; Secure" } else { "" })
}

/// The cookie that ends the browser's session.
pub fn clear_cookie(secure: bool) -> String {
    format!("{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{}", if secure { "; Secure" } else { "" })
}

/// The session token the request carries, if any.
pub fn token_of(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .find_map(|pair| {
            let (name, value) = pair.trim().split_once('=')?;
            (name == COOKIE_NAME).then(|| value.trim()).filter(|v| !v.is_empty())
        })
}

/// Whether the browser reached the host over HTTPS (through a reverse proxy that says so).
pub fn is_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').next().is_some_and(|p| p.trim().eq_ignore_ascii_case("https")))
}

/// The address a request comes from. `X-Forwarded-For` counts only when the peer is a proxy on this machine or
/// the private network: anyone else could write whatever they like in it.
pub fn client_ip(peer: std::net::IpAddr, headers: &HeaderMap) -> String {
    let trusted = match peer {
        std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        std::net::IpAddr::V6(v6) => v6.is_loopback() || (v6.segments()[0] & 0xfe00) == 0xfc00,
    };
    if trusted {
        if let Some(first) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()).and_then(|v| v.split(',').next()) {
            if let Ok(ip) = first.trim().parse::<std::net::IpAddr>() {
                return ip.to_string();
            }
        }
    }
    peer.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    fn leak(s: Sessions) -> &'static Sessions {
        Box::leak(Box::new(s))
    }

    #[test]
    fn a_session_is_found_by_its_token_and_only_a_hash_is_kept() {
        let s = Sessions::open(None);
        let (token, info) = s.create("max", "Firefox", "1.2.3.4", 1_000).unwrap();
        assert_eq!(token.len(), 64);
        assert_eq!(s.lookup(&token, 2_000).unwrap().user, "max");
        assert!(s.lookup("nope", 2_000).is_none());
        assert!(s.lookup("", 2_000).is_none());
        let stored = s.lock()[0].clone();
        assert_ne!(stored.token_hash, token);
        assert!(!serde_json::to_string(&stored).unwrap().contains(&token));
        assert_eq!(stored.id, info.id);
        assert_eq!(s.list(Some("max")).len(), 1);
        assert!(s.list(Some("other")).is_empty());
    }

    #[test]
    fn sessions_slide_and_expire() {
        let s = Sessions::open(None);
        let (token, _) = s.create("max", "", "", 0).unwrap();
        let day = 24 * 3600 * 1000;
        assert!(s.lookup(&token, 29 * day).is_some());
        // Used on day 29, so still alive on day 58.
        assert!(s.lookup(&token, 58 * day).is_some());
        assert!(s.lookup(&token, 100 * day).is_none());
        assert!(s.list(None).is_empty());
    }

    #[test]
    fn revoking_ends_the_session_and_wakes_its_sockets() {
        let s = leak(Sessions::open(None));
        let (token, info) = s.create("max", "", "", 0).unwrap();
        let (other_token, _) = s.create("pal", "", "", 0).unwrap();
        let (mine, theirs) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        let _g1 = s.register_socket(Some(info.id.clone()), "max", Arc::clone(&mine));
        let _g2 = s.register_socket(None, "pal", Arc::clone(&theirs));
        assert!(s.online("max") && s.online("pal") && !s.online("ghost"));
        assert_eq!(s.revoke(&info.id, 5).as_deref(), Some("max"));
        assert!(s.lookup(&token, 6).is_none());
        assert!(s.lookup(&other_token, 6).is_some());
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        rt.block_on(async {
            assert!(tokio::time::timeout(std::time::Duration::from_millis(50), mine.notified()).await.is_ok(), "the socket of the ended session is woken");
            assert!(tokio::time::timeout(std::time::Duration::from_millis(50), theirs.notified()).await.is_err(), "another user's is not");
        });
        s.revoke_user("pal", 7);
        assert!(s.lookup(&other_token, 8).is_none());
        rt.block_on(async {
            assert!(tokio::time::timeout(std::time::Duration::from_millis(50), theirs.notified()).await.is_ok());
        });
        drop(_g2);
        assert!(!s.online("pal"));
    }

    #[test]
    fn sessions_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("flowcode-sessions-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("sessions.json");
        let s = Sessions::open(Some(path.clone()));
        let (token, _) = s.create("max", "ua", "ip", 10).unwrap();
        let again = Sessions::open(Some(path.clone()));
        assert_eq!(again.lookup(&token, 20).unwrap().user, "max");
        assert!(!std::fs::read_to_string(&path).unwrap().contains(&token));
        again.retain_users(|u| u != "max", 30);
        assert!(again.lookup(&token, 40).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn five_wrong_logins_block_a_key_for_a_minute() {
        let s = Sessions::open(None);
        let keys = vec!["ip:1.1.1.1".to_string(), "user:max".to_string()];
        for t in 0..4 {
            s.login_failed(&keys, t);
            assert!(s.blocked(&keys, t).is_none());
        }
        s.login_failed(&keys, 4);
        let wait = s.blocked(&keys, 5).unwrap();
        assert!((59..=60).contains(&wait), "{wait}");
        // Another address is not blocked unless it names the same user.
        assert!(s.blocked(&["ip:2.2.2.2".to_string()], 5).is_none());
        assert!(s.blocked(&["ip:2.2.2.2".to_string(), "user:max".to_string()], 5).is_some());
        assert!(s.blocked(&keys, 61_000).is_none());
        s.login_failed(&keys, 70_000);
        s.login_ok(&keys);
        assert!(s.limiter.lock().unwrap().keys.is_empty());
    }

    #[test]
    fn cookies_are_read_by_exact_name_and_flagged() {
        let mut h = HeaderMap::new();
        h.append(COOKIE, HeaderValue::from_static("xflowcode_user=bad; flowcode_user=good"));
        h.append(COOKIE, HeaderValue::from_static("other=1"));
        assert_eq!(token_of(&h), Some("good"));
        let mut h = HeaderMap::new();
        h.append(COOKIE, HeaderValue::from_static("flowcode_user="));
        assert_eq!(token_of(&h), None);
        assert_eq!(token_of(&HeaderMap::new()), None);
        let c = session_cookie("t", false);
        assert!(c.starts_with("flowcode_user=t;") && c.contains("HttpOnly") && c.contains("SameSite=Lax") && !c.contains("Secure"));
        assert!(session_cookie("t", true).ends_with("; Secure"));
        assert!(clear_cookie(false).contains("Max-Age=0"));
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        assert!(is_https(&h));
        assert!(!is_https(&HeaderMap::new()));
    }

    #[test]
    fn the_forwarded_address_counts_only_from_a_local_proxy() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", HeaderValue::from_static("9.9.9.9, 10.0.0.1"));
        assert_eq!(client_ip("127.0.0.1".parse().unwrap(), &h), "9.9.9.9");
        assert_eq!(client_ip("172.18.0.2".parse().unwrap(), &h), "9.9.9.9");
        assert_eq!(client_ip("8.8.8.8".parse().unwrap(), &h), "8.8.8.8");
        assert_eq!(client_ip("127.0.0.1".parse().unwrap(), &HeaderMap::new()), "127.0.0.1");
        h.insert("x-forwarded-for", HeaderValue::from_static("not an ip"));
        assert_eq!(client_ip("127.0.0.1".parse().unwrap(), &h), "127.0.0.1");
    }
}
