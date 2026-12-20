//! The headless host's accounts: a Linux user each (see `sandbox`), a password (argon2id) and a role. The
//! list lives in `users.json` next to `headless.json` (the app config dir, which the volume keeps), readable by
//! the host only. Everything here is plain data and rules, so it runs - and is tested - on any OS; making the
//! Linux account is `sandbox`'s business.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use serde::{Deserialize, Serialize};

/// Least password length, for a chosen password and a temporary one alike.
pub const MIN_PASSWORD: usize = 10;
const MAX_PASSWORD: usize = 256;
/// The first uid of an account; below it live the system's and the host's own (568).
pub const FIRST_UID: u32 = 10_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    User,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Admin => "admin",
            Role::User => "user",
        }
    }

    pub fn parse(text: &str) -> Option<Role> {
        match text {
            "admin" => Some(Role::Admin),
            "user" => Some(Role::User),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub name: String,
    pub display: String,
    pub uid: u32,
    pub role: Role,
    #[serde(default)]
    pub disabled: bool,
    pub password_hash: String,
    #[serde(default)]
    pub must_change_password: bool,
    #[serde(default)]
    pub default_agent: Option<String>,
    pub created_at: u64,
    #[serde(default)]
    pub last_login_at: Option<u64>,
}

impl User {
    pub fn home(&self) -> PathBuf {
        home_of(&self.name)
    }
}

/// `/home/<name>`: where an account lives (the volume of the image).
pub fn home_of(name: &str) -> PathBuf {
    Path::new(HOME_ROOT).join(name)
}

pub const HOME_ROOT: &str = "/home";

#[derive(Debug, PartialEq, Eq)]
pub enum UserError {
    /// The name breaks the rule (`valid_name`) or is a system one.
    Name,
    Exists,
    NotFound,
    Weak,
    /// Would leave the host without an enabled admin.
    LastAdmin,
    /// An admin acting on their own account in a way that locks them out.
    SelfAction,
    Io(String),
}

impl UserError {
    pub fn text(&self) -> String {
        match self {
            UserError::Name => "invalid name (a-z, 0-9, _ and -, 2-32 characters, starting with a letter)".into(),
            UserError::Exists => "that name is taken".into(),
            UserError::NotFound => "no such user".into(),
            UserError::Weak => format!("the password needs at least {MIN_PASSWORD} characters"),
            UserError::LastAdmin => "that would leave the host without an administrator".into(),
            UserError::SelfAction => "an administrator cannot do that to their own account".into(),
            UserError::Io(e) => e.clone(),
        }
    }
}

/// Names no account may take: the system's, the image's and the host's own.
const RESERVED: &[&str] = &[
    "root", "flowcode", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp", "proxy", "www-data", "backup", "list", "irc", "gnats",
    "nobody", "systemd-network", "systemd-resolve", "messagebus", "sshd", "node", "postgres", "mysql", "redis", "docker", "sudo", "wheel", "adm", "shadow",
    "users", "staff", "operator", "ubuntu", "debian", "git",
];

/// `^[a-z][a-z0-9_-]{1,31}$`, and not a reserved name.
pub fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (2..=32).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
        && !RESERVED.contains(&name)
}

/// A display name to show: control characters out, trimmed, 64 characters at most; the account name when nothing is left.
pub fn clean_display(raw: &str, fallback: &str) -> String {
    let text: String = raw.chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(64).collect();
    if text.is_empty() {
        fallback.to_string()
    } else {
        text
    }
}

// ---- passwords -------------------------------------------------------------------------------------------

fn argon(params: Option<Params>) -> Result<Argon2<'static>, String> {
    match params {
        Some(p) => Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, p)),
        None => Ok(Argon2::default()),
    }
}

/// Hashes a password (argon2id, a random salt, PHC string). Slow on purpose: not on an async worker.
pub fn hash_password(password: &str) -> Result<String, String> {
    hash_with(password, None)
}

fn hash_with(password: &str, params: Option<Params>) -> Result<String, String> {
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|e| e.to_string())?;
    let salt = SaltString::encode_b64(&salt).map_err(|e| e.to_string())?;
    let hash = argon(params)?.hash_password(password.as_bytes(), &salt).map_err(|e| e.to_string())?;
    Ok(hash.to_string())
}

/// Whether `password` is the one `hash` holds (any PHC string; a malformed one never matches).
pub fn verify_password(hash: &str, password: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(hash) else { return false };
    Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok()
}

/// A password that can be chosen: long enough, not absurdly long.
pub fn strong_enough(password: &str) -> bool {
    let n = password.chars().count();
    n >= MIN_PASSWORD && password.len() <= MAX_PASSWORD
}

/// Characters of a temporary password: no look-alikes (0/o, 1/l/i). 31 of them.
const TEMP_ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";

/// A temporary password: 16 characters, read out loud or typed once.
pub fn temp_password() -> Result<String, String> {
    let mut out = String::with_capacity(16);
    // 248 = 31 * 8: bytes above it would favour the first letters.
    while out.len() < 16 {
        let mut buf = [0u8; 32];
        getrandom::fill(&mut buf).map_err(|e| e.to_string())?;
        for b in buf {
            if b < 248 && out.len() < 16 {
                out.push(TEMP_ALPHABET[(b % 31) as usize] as char);
            }
        }
    }
    Ok(out)
}

// ---- the list --------------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct UserList {
    pub users: Vec<User>,
}

impl UserList {
    pub fn find(&self, name: &str) -> Option<&User> {
        self.users.iter().find(|u| u.name == name)
    }

    pub fn find_mut(&mut self, name: &str) -> Option<&mut User> {
        self.users.iter_mut().find(|u| u.name == name)
    }

    pub fn is_empty(&self) -> bool {
        self.users.is_empty()
    }

    /// The oldest enabled admin: whom the space key, the stdin `pair` code and the devices of an older host belong to.
    pub fn first_admin(&self) -> Option<&User> {
        self.users.iter().filter(|u| u.role == Role::Admin && !u.disabled).min_by_key(|u| u.created_at)
    }

    fn enabled_admins(&self) -> usize {
        self.users.iter().filter(|u| u.role == Role::Admin && !u.disabled).count()
    }

    /// The uid the next account gets: above every one in use and `FIRST_UID`.
    pub fn next_uid(&self) -> u32 {
        self.users.iter().map(|u| u.uid + 1).max().unwrap_or(FIRST_UID).max(FIRST_UID)
    }

    /// Adds an account with an already hashed password.
    pub fn add(&mut self, name: &str, display: &str, role: Role, password_hash: String, must_change: bool, default_agent: Option<String>, now: u64) -> Result<User, UserError> {
        if !valid_name(name) {
            return Err(UserError::Name);
        }
        if self.find(name).is_some() {
            return Err(UserError::Exists);
        }
        let user = User {
            name: name.to_string(),
            display: clean_display(display, name),
            uid: self.next_uid(),
            role,
            disabled: false,
            password_hash,
            must_change_password: must_change,
            default_agent: default_agent.filter(|a| !a.trim().is_empty()),
            created_at: now,
            last_login_at: None,
        };
        self.users.push(user.clone());
        Ok(user)
    }

    /// Whether `name` could stop being an enabled admin (disabled, demoted, deleted) without leaving none.
    fn can_lose_admin(&self, name: &str) -> bool {
        match self.find(name) {
            Some(u) if u.role == Role::Admin && !u.disabled => self.enabled_admins() > 1,
            _ => true,
        }
    }

    /// `actor` is who asks (`None`: the host's own stdin), refused to turn their own account off.
    pub fn set_disabled(&mut self, name: &str, disabled: bool, actor: Option<&str>) -> Result<(), UserError> {
        if self.find(name).is_none() {
            return Err(UserError::NotFound);
        }
        if disabled {
            if actor == Some(name) {
                return Err(UserError::SelfAction);
            }
            if !self.can_lose_admin(name) {
                return Err(UserError::LastAdmin);
            }
        }
        if let Some(u) = self.find_mut(name) {
            u.disabled = disabled;
        }
        Ok(())
    }

    pub fn set_role(&mut self, name: &str, role: Role, actor: Option<&str>) -> Result<(), UserError> {
        let Some(user) = self.find(name) else { return Err(UserError::NotFound) };
        if user.role == role {
            return Ok(());
        }
        if role == Role::User {
            if actor == Some(name) {
                return Err(UserError::SelfAction);
            }
            if !self.can_lose_admin(name) {
                return Err(UserError::LastAdmin);
            }
        }
        if let Some(u) = self.find_mut(name) {
            u.role = role;
        }
        Ok(())
    }

    pub fn remove(&mut self, name: &str, actor: Option<&str>) -> Result<User, UserError> {
        if self.find(name).is_none() {
            return Err(UserError::NotFound);
        }
        if actor == Some(name) {
            return Err(UserError::SelfAction);
        }
        if !self.can_lose_admin(name) {
            return Err(UserError::LastAdmin);
        }
        let at = self.users.iter().position(|u| u.name == name).ok_or(UserError::NotFound)?;
        Ok(self.users.remove(at))
    }

    pub fn set_password(&mut self, name: &str, password_hash: String, must_change: bool) -> Result<(), UserError> {
        let user = self.find_mut(name).ok_or(UserError::NotFound)?;
        user.password_hash = password_hash;
        user.must_change_password = must_change;
        Ok(())
    }
}

// ---- the file --------------------------------------------------------------------------------------------

/// The accounts and where they are kept. One per process (`init`), read and changed under its lock.
pub struct Users {
    path: PathBuf,
    list: Mutex<UserList>,
}

static USERS: OnceLock<Users> = OnceLock::new();

/// Opens the store of this process; the file may not exist yet (no account: the host asks for a first run).
pub fn init(path: PathBuf) -> &'static Users {
    USERS.get_or_init(|| {
        let list = Users::read(&path);
        Users { path, list: Mutex::new(list) }
    })
}

/// The store, once `init` ran (the headless host does at start; the desktop app never).
pub fn get() -> Option<&'static Users> {
    USERS.get()
}

impl Users {
    /// A store on its own file (what `init` makes, for one that is not the process's).
    #[cfg(test)]
    pub fn open(path: PathBuf) -> Users {
        let list = Users::read(&path);
        Users { path, list: Mutex::new(list) }
    }

    fn read(path: &Path) -> UserList {
        let Ok(text) = std::fs::read_to_string(path) else { return UserList::default() };
        serde_json::from_str(&text).unwrap_or_else(|e| {
            eprintln!("headless: invalid {}: {e}", path.display());
            UserList::default()
        })
    }

    pub fn lock(&self) -> MutexGuard<'_, UserList> {
        self.list.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Runs `f` on the list and saves it afterwards, whatever `f` answers (a refused change leaves it as it was).
    pub fn change<R>(&self, f: impl FnOnce(&mut UserList) -> R) -> Result<R, UserError> {
        let mut list = self.lock();
        let out = f(&mut list);
        save_to(&self.path, &list).map_err(UserError::Io)?;
        Ok(out)
    }

    pub fn snapshot(&self) -> UserList {
        self.lock().clone()
    }

    pub fn find(&self, name: &str) -> Option<User> {
        self.lock().find(name).cloned()
    }

    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }

    pub fn first_admin(&self) -> Option<User> {
        self.lock().first_admin().cloned()
    }

    /// Whether `name` is an enabled account.
    pub fn is_active(&self, name: &str) -> bool {
        self.lock().find(name).is_some_and(|u| !u.disabled)
    }

    /// Checks a login. The hash is checked outside the lock (it takes a while). A wrong name costs the same as a
    /// wrong password.
    pub fn check_login(&self, name: &str, password: &str) -> Result<User, LoginError> {
        let user = self.find(name);
        let hash = user.as_ref().map_or_else(dummy_hash, |u| u.password_hash.clone());
        let ok = verify_password(&hash, password);
        match user {
            Some(u) if ok => {
                if u.disabled {
                    Err(LoginError::Disabled)
                } else {
                    Ok(u)
                }
            }
            _ => Err(LoginError::Invalid),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum LoginError {
    Invalid,
    Disabled,
}

/// A hash to spend the time on when the name is unknown, so a login does not tell which names exist.
fn dummy_hash() -> String {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| hash_password("not-a-real-password-x").unwrap_or_default()).clone()
}

/// Writes the list, readable by the host alone, replacing the file whole.
pub fn save_to(path: &Path, list: &UserList) -> Result<(), String> {
    let text = serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?;
    write_private(path, &text)
}

/// `<path>.tmp` made 0600 (where there are modes), then renamed over `path`.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&tmp).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    file.write_all(bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(&tmp, path).map_err(|e| format!("cannot replace {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Cheap argon2 parameters: the tests check the rules, not the cost.
    fn quick(password: &str) -> String {
        hash_with(password, Params::new(8, 1, 1, None).ok()).unwrap()
    }

    fn list_with(users: &[(&str, Role)]) -> UserList {
        let mut list = UserList::default();
        for (i, (name, role)) in users.iter().enumerate() {
            list.add(name, name, *role, quick("password-123"), false, None, 100 + i as u64).unwrap();
        }
        list
    }

    #[test]
    fn names_follow_the_rule_and_reserved_ones_are_refused() {
        for ok in ["ab", "max", "max-moffa", "a_b9", "admin", &"a".repeat(32)] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "a", "Max", "1max", "-max", "ma x", "ma.x", "max/..", "mäx", &"a".repeat(33), "root", "flowcode", "nobody", "daemon"] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[test]
    fn passwords_hash_to_argon2id_and_verify() {
        let hash = quick("correct horse");
        assert!(hash.starts_with("$argon2id$"));
        // `verify_password` takes the parameters from the hash itself.
        assert!(verify_password(&hash, "correct horse"));
        assert!(!verify_password(&hash, "correct horsf"));
        assert!(!verify_password("not a hash", "x"));
        assert_ne!(quick("same"), quick("same"), "every hash has its own salt");
    }

    #[test]
    fn the_password_rule_and_temporary_passwords() {
        assert!(!strong_enough("123456789"));
        assert!(strong_enough("1234567890"));
        assert!(!strong_enough(&"x".repeat(MAX_PASSWORD + 1)));
        let (a, b) = (temp_password().unwrap(), temp_password().unwrap());
        assert_eq!(a.len(), 16);
        assert!(a.bytes().all(|c| TEMP_ALPHABET.contains(&c)));
        assert_ne!(a, b);
        assert!(strong_enough(&a));
    }

    #[test]
    fn accounts_get_distinct_uids_from_the_first() {
        let list = list_with(&[("one", Role::Admin), ("two", Role::User)]);
        assert_eq!(list.users[0].uid, FIRST_UID);
        assert_eq!(list.users[1].uid, FIRST_UID + 1);
        assert_eq!(list.next_uid(), FIRST_UID + 2);
        let mut list = list;
        assert_eq!(list.add("one", "x", Role::User, String::new(), false, None, 1), Err(UserError::Exists));
        assert_eq!(list.add("root", "x", Role::User, String::new(), false, None, 1), Err(UserError::Name));
        assert_eq!(list.users[0].display, "one");
    }

    #[test]
    fn the_last_admin_cannot_leave_and_nobody_locks_themselves_out() {
        let mut list = list_with(&[("boss", Role::Admin), ("pal", Role::User)]);
        assert_eq!(list.set_disabled("boss", true, None), Err(UserError::LastAdmin));
        assert_eq!(list.set_role("boss", Role::User, None), Err(UserError::LastAdmin));
        assert_eq!(list.remove("boss", None).unwrap_err(), UserError::LastAdmin);
        list.set_role("pal", Role::Admin, Some("boss")).unwrap();
        assert_eq!(list.set_disabled("boss", true, Some("boss")), Err(UserError::SelfAction));
        assert_eq!(list.remove("boss", Some("boss")).unwrap_err(), UserError::SelfAction);
        list.set_disabled("boss", true, Some("pal")).unwrap();
        // `boss` is off now, so `pal` is the last enabled admin.
        assert_eq!(list.set_disabled("pal", true, None), Err(UserError::LastAdmin));
        assert_eq!(list.first_admin().unwrap().name, "pal");
        assert_eq!(list.remove("ghost", None).unwrap_err(), UserError::NotFound);
        list.remove("boss", Some("pal")).unwrap();
        assert!(list.find("boss").is_none());
    }

    #[test]
    fn the_first_admin_is_the_oldest_enabled_one() {
        let mut list = list_with(&[("late", Role::Admin), ("early", Role::Admin)]);
        list.find_mut("early").unwrap().created_at = 1;
        assert_eq!(list.first_admin().unwrap().name, "early");
        list.find_mut("early").unwrap().disabled = true;
        assert_eq!(list.first_admin().unwrap().name, "late");
        assert!(list_with(&[("only", Role::User)]).first_admin().is_none());
    }

    #[test]
    fn the_file_round_trips_and_a_login_checks_the_password() {
        let dir = std::env::temp_dir().join(format!("flowcode-users-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("users.json");
        let store = Users::open(path.clone());
        assert!(store.is_empty());
        store.change(|l| l.add("max", "Max M.", Role::Admin, quick("long enough pw"), false, Some("claude".into()), 5).unwrap()).unwrap();
        let again = Users::open(path.clone());
        let user = again.find("max").unwrap();
        assert_eq!((user.display.as_str(), user.default_agent.as_deref(), user.role), ("Max M.", Some("claude"), Role::Admin));
        assert_eq!(again.check_login("max", "long enough pw").unwrap().name, "max");
        assert_eq!(again.check_login("max", "wrong").unwrap_err(), LoginError::Invalid);
        assert_eq!(again.check_login("ghost", "long enough pw").unwrap_err(), LoginError::Invalid);
        again.change(|l| l.add("two", "Two", Role::Admin, quick("long enough pw"), false, None, 6).unwrap()).unwrap();
        again.change(|l| l.set_disabled("max", true, None).unwrap()).unwrap();
        assert_eq!(again.check_login("max", "wrong").unwrap_err(), LoginError::Invalid);
        assert_eq!(again.check_login("max", "long enough pw").unwrap_err(), LoginError::Disabled);
        let json = std::fs::read_to_string(&path).unwrap();
        assert!(json.contains("\"passwordHash\"") && json.contains("\"mustChangePassword\""));
        assert!(!json.contains("long enough pw"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn display_names_are_cleaned() {
        assert_eq!(clean_display("  Max\u{7} M. ", "max"), "Max M.");
        assert_eq!(clean_display("\n\t", "max"), "max");
        assert_eq!(clean_display(&"x".repeat(100), "max").chars().count(), 64);
    }
}
