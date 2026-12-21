//! The one shared install of the agent CLIs on the headless host. The admin installs and updates them from
//! Settings (`agent_updates`); every account runs them under its own uid with its own sign-in in its own home.
//! The prefix lives on the `/home` volume so it survives image updates; its `bin` comes first on every PATH.
//! Only unix hosts have it (the container); everywhere else `prefix()` is `None` and nothing here acts.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Where the shared agents live unless `FLOWCODE_AGENTS_DIR` says otherwise.
pub const DEFAULT_PREFIX: &str = "/home/.flowcode-agents";

/// The shared prefix: only on a headless unix host.
pub fn prefix() -> Option<PathBuf> {
    if !cfg!(unix) || !super::active() {
        return None;
    }
    let dir = std::env::var("FLOWCODE_AGENTS_DIR").ok().map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    Some(PathBuf::from(dir.as_deref().unwrap_or(DEFAULT_PREFIX)))
}

/// The prefix when it can be used: it exists (the entrypoint makes it) or can be made now.
pub fn available() -> Option<PathBuf> {
    let prefix = prefix()?;
    if !prefix.is_dir() {
        std::fs::create_dir_all(&prefix).ok()?;
    }
    prefix.is_dir().then_some(prefix)
}

pub fn bin_dir(prefix: &Path) -> PathBuf {
    prefix.join("bin")
}

/// Where `uv tool` keeps its environments (`UV_TOOL_DIR`).
pub fn uv_dir(prefix: &Path) -> PathBuf {
    prefix.join("uv")
}

/// `base` (a PATH value) with the prefix's `bin` first and no second copy of it. Plain function, tested anywhere.
pub fn path_with(prefix: &Path, base: Option<OsString>) -> OsString {
    let bin = bin_dir(prefix);
    let mut dirs = vec![bin.clone()];
    if let Some(base) = &base {
        dirs.extend(std::env::split_paths(base).filter(|d| *d != bin));
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| base.unwrap_or_default())
}

/// The PATH a user's child gets: `base` (what the caller set, else the host's own) behind the shared `bin`.
pub fn child_path(base: Option<OsString>) -> Option<OsString> {
    let prefix = prefix()?;
    Some(path_with(&prefix, base.or_else(|| std::env::var_os("PATH"))))
}

/// Once at start: the host's own PATH gets the shared `bin` first, so `command -v claude` sees the shared agents.
pub fn init() {
    if let Some(prefix) = available() {
        std::env::set_var("PATH", path_with(&prefix, std::env::var_os("PATH")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bin_goes_first_once() {
        let p = Path::new("/p");
        let sep = if cfg!(windows) { ";" } else { ":" };
        let base = OsString::from(format!("/usr/bin{sep}/p/bin{sep}/bin"));
        let out = path_with(p, Some(base));
        let dirs: Vec<PathBuf> = std::env::split_paths(&out).collect();
        assert_eq!(dirs, vec![PathBuf::from("/p/bin"), PathBuf::from("/usr/bin"), PathBuf::from("/bin")]);
        assert_eq!(std::env::split_paths(&path_with(p, None)).collect::<Vec<_>>(), vec![PathBuf::from("/p/bin")]);
    }
}
