//! Whose home a piece of work reads. A headless host with accounts serves several users from one process, so
//! "the home folder" is not the process's: it is the connection's account's. The work of a request runs inside
//! `scope` (async) or `run` (a blocking closure) with that home, and `fs::user_home` and the readers built on it
//! (agent folders, profiles, history) answer with it. No scope - the desktop app, a host without accounts, a
//! background task - means the process's own home, as always.
//!
//! The home travels with the task (a tokio task-local) and, on the blocking pool, with the thread for the
//! duration of one closure (`crate::blocking` copies it over). Nothing is global, so two accounts' requests
//! never see each other's home.

use std::cell::RefCell;
use std::future::Future;
use std::path::{Path, PathBuf};

tokio::task_local! {
    static TASK_HOME: Option<PathBuf>;
}

thread_local! {
    static THREAD_HOME: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

/// The home the current work reads, if it has one of its own.
pub(crate) fn current() -> Option<PathBuf> {
    THREAD_HOME.with(|h| h.borrow().clone()).or_else(|| TASK_HOME.try_with(Clone::clone).ok().flatten())
}

/// Whether the current work reads an account's home (and not the process's).
pub(crate) fn active() -> bool {
    current().is_some()
}

/// Polls `fut` with `home` as its home. `None` leaves it as it is.
pub(crate) async fn scope<F: Future>(home: Option<PathBuf>, fut: F) -> F::Output {
    match home {
        Some(home) => TASK_HOME.scope(Some(home), fut).await,
        None => fut.await,
    }
}

/// `tauri::async_runtime::spawn`, with the work keeping the home of the task that starts it.
pub(crate) fn spawn<F>(fut: F)
where
    F: Future<Output = ()> + Send + 'static,
{
    tauri::async_runtime::spawn(scope(current(), fut));
}

/// Runs `f` on this thread with `home` as its home (a blocking closure; restored afterwards, even on a panic).
pub(crate) fn run<T>(home: Option<PathBuf>, f: impl FnOnce() -> T) -> T {
    struct Restore(Option<PathBuf>);
    impl Drop for Restore {
        fn drop(&mut self) {
            let previous = self.0.take();
            THREAD_HOME.with(|h| *h.borrow_mut() = previous);
        }
    }
    let Some(home) = home else { return f() };
    let _restore = Restore(THREAD_HOME.with(|h| h.borrow_mut().replace(home)));
    f()
}

/// `path` as `current()` may read it: `path` itself without an account's home; with one, `path` when it - symlinks
/// resolved, the part not there yet as it is - stays inside that home, and `None` when it leads out.
pub(crate) fn confined(path: &Path) -> Option<PathBuf> {
    let Some(home) = current() else { return Some(path.to_path_buf()) };
    crate::headless::confine::guard(&[home], &path.to_string_lossy()).ok().map(|_| path.to_path_buf())
}

/// The account whose home is scoped, on a host with accounts (what its children run as).
pub(crate) fn scoped_run_as() -> Option<crate::headless::RunAs> {
    crate::headless::run_as_of_home(&current()?)
}

/// `flowcode_shared::run_command_blocking_timeout_in`, as the account on a host with accounts: a command the host
/// runs for a request (an agent's status, its agent list, a logout) is a process of the request's own account, with
/// its home and none of the host's capabilities (`confine::wrap_std`). Anywhere else it is the plain call.
pub(crate) fn run_command(command: &str, envs: &[(String, String)], timeout: std::time::Duration, cwd: Option<&Path>) -> std::io::Result<std::process::Output> {
    let Some(run_as) = scoped_run_as() else {
        return flowcode_shared::run_command_blocking_timeout_in(command, envs, timeout, cwd);
    };
    let mut plain = flowcode_shared::shell_command(command, envs);
    plain.current_dir(cwd.unwrap_or(&run_as.home));
    let mut wrapped = crate::headless::confine::wrap_std(&plain, &run_as);
    let child = wrapped.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn()?;
    flowcode_shared::wait_with_timeout(child, timeout)
}

/// Whether `path` may be read as the current home's: always without a scoped home; with one, `path` must lie under
/// that home and no part of it - the home aside - may be a symlink (what it resolves to is what it says). A path that
/// is not there is fine: reading it fails by itself.
pub(crate) fn plain(path: &Path) -> bool {
    let Some(home) = current() else { return true };
    let Ok(rest) = path.strip_prefix(&home) else { return false };
    let Ok(real_home) = home.canonicalize() else { return false };
    match path.canonicalize() {
        Ok(real) => real == real_home.join(rest),
        Err(_) => true,
    }
}

/// `std::fs::read_dir` for what an account's files are read through: with a scoped home it refuses a folder that
/// is (or sits behind) a link, and leaves out entries that are links, so nothing is read through a link the
/// account planted. Without one it is `read_dir`.
pub(crate) fn read_dir(dir: &Path) -> std::io::Result<impl Iterator<Item = std::io::Result<std::fs::DirEntry>>> {
    let guarded = active();
    if guarded && !plain(dir) {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "link refused"));
    }
    Ok(std::fs::read_dir(dir)?.filter(move |entry| {
        !guarded || entry.as_ref().map_or(true, |e| e.file_type().is_ok_and(|t| !t.is_symlink()))
    }))
}

/// `std::fs::read_to_string` for the same.
pub(crate) fn read_to_string(path: &Path) -> std::io::Result<String> {
    if !plain(path) {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "link refused"));
    }
    // A file swapped for a link after the check above: O_NOFOLLOW makes the open itself refuse it.
    #[cfg(unix)]
    if active() {
        use std::io::Read;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path)?;
        let mut out = String::new();
        file.read_to_string(&mut out)?;
        return Ok(out);
    }
    std::fs::read_to_string(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_scope_means_the_process_home() {
        assert_eq!(current(), None);
        assert!(!active());
    }

    #[test]
    fn a_blocking_closure_sees_its_home_and_leaves_none_behind() {
        let seen = run(Some(PathBuf::from("/home/max")), || current());
        assert_eq!(seen, Some(PathBuf::from("/home/max")));
        assert_eq!(current(), None);
        let nested = run(Some(PathBuf::from("/home/a")), || run(Some(PathBuf::from("/home/b")), current).zip(current()));
        assert_eq!(nested, Some((PathBuf::from("/home/b"), PathBuf::from("/home/a"))));
    }

    #[tokio::test]
    async fn a_task_keeps_its_own_home_across_awaits() {
        let a = scope(Some(PathBuf::from("/home/a")), async {
            tokio::task::yield_now().await;
            current()
        });
        let b = scope(Some(PathBuf::from("/home/b")), async {
            tokio::task::yield_now().await;
            current()
        });
        assert_eq!(tokio::join!(a, b), (Some(PathBuf::from("/home/a")), Some(PathBuf::from("/home/b"))));
        assert_eq!(scope(None, async { current() }).await, None);
    }

    #[cfg(unix)]
    #[test]
    fn nothing_is_read_through_a_link_inside_the_home() {
        let base = std::env::temp_dir().join(format!("flowcode-homectx-links-{}", std::process::id()));
        let (home, other) = (base.join("max"), base.join("pal"));
        std::fs::create_dir_all(home.join("real")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(home.join("real/a.txt"), "mine").unwrap();
        std::fs::write(other.join("secret.txt"), "theirs").unwrap();
        std::os::unix::fs::symlink(&other, home.join("out")).unwrap();
        std::os::unix::fs::symlink(other.join("secret.txt"), home.join("real/b.txt")).unwrap();
        run(Some(home.clone()), || {
            assert!(read_dir(&home.join("out")).is_err());
            assert_eq!(read_to_string(&home.join("real/a.txt")).unwrap(), "mine");
            assert!(read_to_string(&home.join("real/b.txt")).is_err());
            let names: Vec<_> = read_dir(&home.join("real")).unwrap().flatten().map(|e| e.file_name()).collect();
            assert_eq!(names, vec![std::ffi::OsString::from("a.txt")]);
        });
        assert!(read_dir(&home.join("out")).is_ok(), "without an account nothing is held back");
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn a_path_leading_out_of_the_home_is_not_confined() {
        let base = std::env::temp_dir().join(format!("flowcode-homectx-{}", std::process::id()));
        let (home, other) = (base.join("max"), base.join("pal"));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        run(Some(home.clone()), || {
            assert!(confined(&home.join(".claude")).is_some());
            assert!(confined(&other).is_none());
        });
        assert!(confined(&other).is_some(), "without an account nothing is held back");
        let _ = std::fs::remove_dir_all(base);
    }
}
