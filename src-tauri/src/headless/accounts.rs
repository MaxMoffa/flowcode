//! What changes an account, whoever asks (the web API of `authapi`, the host's own stdin): each makes the Linux
//! account, saves the list, and - when someone is turned off - ends what they had running. Blocking (argon2,
//! `useradd`): never on an async worker.

use tauri::{AppHandle, Manager};

use super::confine;
use super::sessions;
use super::users::{self, Role, User, UserError, Users};
use crate::util::now_ms;

fn store() -> Result<&'static Users, UserError> {
    users::get().ok_or_else(|| UserError::Io("the account store is not open".into()))
}

/// A new account. With no `password` a temporary one is made (and must be changed at the first login); the
/// temporary password comes back for whoever asked to read out.
pub fn create(name: &str, display: &str, role: Role, password: Option<&str>, default_agent: Option<String>) -> Result<(User, Option<String>), UserError> {
    if !users::valid_name(name) {
        return Err(UserError::Name);
    }
    let (plain, temporary) = match password {
        Some(p) => {
            if !users::strong_enough(p) {
                return Err(UserError::Weak);
            }
            (p.to_string(), false)
        }
        None => (users::temp_password().map_err(UserError::Io)?, true),
    };
    let hash = users::hash_password(&plain).map_err(UserError::Io)?;
    let store = store()?;
    let user = store.change(|list| list.add(name, display, role, hash, temporary, default_agent, now_ms()))??;
    // The Linux side; a failure takes the entry back, so the name is free to try again.
    if let Err(e) = confine::ensure_account(&user) {
        let _ = store.change(|list| list.users.retain(|u| u.name != user.name));
        return Err(UserError::Io(e));
    }
    Ok((user, temporary.then_some(plain)))
}

/// A new temporary password for `name`, to be changed at the next login; every session of theirs ends.
pub fn reset_password(name: &str) -> Result<String, UserError> {
    let plain = users::temp_password().map_err(UserError::Io)?;
    let hash = users::hash_password(&plain).map_err(UserError::Io)?;
    store()?.change(|list| list.set_password(name, hash, true))??;
    end_sessions(name);
    Ok(plain)
}

/// The password the user chose, replacing their own (not temporary any more). Other sessions of theirs end,
/// the one they are on (`keep`) stays.
pub fn change_password(name: &str, new: &str, keep: Option<&str>) -> Result<(), UserError> {
    if !users::strong_enough(new) {
        return Err(UserError::Weak);
    }
    let hash = users::hash_password(new).map_err(UserError::Io)?;
    store()?.change(|list| list.set_password(name, hash, false))??;
    if let Some(sessions) = sessions::get() {
        for s in sessions.list(Some(name)) {
            if Some(s.id.as_str()) != keep {
                sessions.revoke(&s.id, now_ms());
            }
        }
    }
    Ok(())
}

pub fn set_display(name: &str, display: Option<&str>, default_agent: Option<Option<String>>) -> Result<User, UserError> {
    store()?
        .change(|list| {
            let user = list.find_mut(name).ok_or(UserError::NotFound)?;
            if let Some(d) = display {
                user.display = users::clean_display(d, name);
            }
            if let Some(agent) = default_agent {
                user.default_agent = agent.filter(|a| !a.trim().is_empty() && a.len() <= 32);
            }
            Ok(user.clone())
        })?
}

/// Turns an account off or on. Off ends its sessions, sockets, desktop devices, terminals and chats.
pub fn set_disabled(app: &AppHandle, name: &str, disabled: bool, actor: Option<&str>) -> Result<(), UserError> {
    store()?.change(|list| list.set_disabled(name, disabled, actor))??;
    if disabled {
        end_everything(app, name);
    }
    Ok(())
}

pub fn set_role(name: &str, role: Role, actor: Option<&str>) -> Result<(), UserError> {
    store()?.change(|list| list.set_role(name, role, actor))?
}

/// Takes the account away (its home too when `delete_home`), ending all it had.
pub fn delete(app: &AppHandle, name: &str, delete_home: bool, actor: Option<&str>) -> Result<(), UserError> {
    let user = store()?.change(|list| list.remove(name, actor))??;
    end_everything(app, name);
    confine::remove_account(&user, delete_home).map_err(UserError::Io)
}

fn end_sessions(name: &str) {
    if let Some(sessions) = sessions::get() {
        sessions.revoke_user(name, now_ms());
    }
}

/// Sessions, sockets, devices of the desktop app, terminals and chats of `name`.
fn end_everything(app: &AppHandle, name: &str) {
    end_sessions(name);
    if let Some(remote) = app.try_state::<crate::remote::RemoteState>() {
        remote.revoke_user_devices(name);
    }
    super::close_user_tabs(app, name);
}

/// The Linux accounts of every enabled user, made again where the image forgot them (`/etc/passwd` is not in the
/// volume, the homes are). Reports what failed instead of stopping at the first.
pub fn provision_all() -> Vec<String> {
    let Some(store) = users::get() else { return Vec::new() };
    let mut failed = Vec::new();
    for user in store.snapshot().users {
        if let Err(e) = confine::ensure_account(&user) {
            failed.push(format!("{}: {e}", user.name));
        }
    }
    failed
}

/// Marks a login.
pub fn touch_login(name: &str) {
    if let Some(store) = users::get() {
        let _ = store.change(|list| {
            if let Some(u) = list.find_mut(name) {
                u.last_login_at = Some(now_ms());
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_weak_or_badly_named_account_is_refused_before_anything_happens() {
        assert_eq!(create("Bad Name", "x", Role::User, Some("long enough password"), None).unwrap_err(), UserError::Name);
        assert_eq!(create("fine", "x", Role::User, Some("short"), None).unwrap_err(), UserError::Weak);
        assert_eq!(change_password("fine", "short", None).unwrap_err(), UserError::Weak);
    }
}
