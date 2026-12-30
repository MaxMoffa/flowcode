//! The model (with its thinking level) and the mode a new chat of an agent starts with. One value per agent, kept
//! by the backend so this PC's windows, the phones and other PCs agree on it.
//!
//! What the user chose is a pin; without one the default is what the agent itself starts a new session with (its
//! "base", noted at every fresh start), so it follows the agent when that changes.

use std::collections::BTreeMap;

use super::*;

/// Tells the windows that some agent's defaults changed.
const CHANGED_EVENT: &str = "chat-defaults";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Entry {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    /// The thinking level that goes with the default model (pinned or not).
    #[serde(skip_serializing_if = "Option::is_none")]
    thought: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base_mode: Option<String>,
}

type Entries = BTreeMap<String, Entry>;

/// `None` until read from disk.
static ENTRIES: Mutex<Option<Entries>> = Mutex::new(None);

/// The pin while the agent still offers it, else the base.
fn effective(pin: Option<&String>, base: Option<&String>, offered: &[String]) -> Option<String> {
    pin.filter(|p| offered.contains(p)).or_else(|| base.filter(|b| offered.contains(b))).cloned()
}

impl Entry {
    fn default_model(&self, offered: &[String]) -> Option<String> {
        effective(self.model.as_ref(), self.base_model.as_ref(), offered)
    }

    fn default_mode(&self, offered: &[String]) -> Option<String> {
        effective(self.mode.as_ref(), self.base_mode.as_ref(), offered)
    }

    /// Choosing what the agent starts with anyway is no pin: the default keeps following the agent.
    fn pin_model(&mut self, model: Option<String>, current: Option<&str>, thought: Option<String>, offered: &[String]) {
        self.model = model.filter(|m| self.base_model.as_ref() != Some(m));
        // The chat's thinking level belongs to the chat's model: another model starts with its own.
        self.thought = thought.filter(|_| current.is_some() && self.default_model(offered).as_deref() == current);
    }

    fn pin_mode(&mut self, mode: Option<String>) {
        self.mode = mode.filter(|m| self.base_mode.as_ref() != Some(m));
    }

    fn has_choice(&self) -> bool {
        self.model.is_some() || self.mode.is_some() || self.thought.is_some()
    }
}

fn file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("chat-defaults.json"))
}

fn load(app: &AppHandle) -> Entries {
    file(app).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save(app: &AppHandle, entries: &Entries) -> Result<(), String> {
    let path = file(app).ok_or_else(|| "config folder unavailable".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(entries).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn read(app: &AppHandle, key: &str) -> Entry {
    lock(&ENTRIES).get_or_insert_with(|| load(app)).get(key).cloned().unwrap_or_default()
}

/// Changes one entry and saves; tells every view when it moved.
fn update(app: &AppHandle, key: &str, change: impl FnOnce(&mut Entry)) -> Result<(), String> {
    {
        let mut entries = lock(&ENTRIES);
        let entries = entries.get_or_insert_with(|| load(app));
        let before = entries.get(key).cloned().unwrap_or_default();
        let mut after = before.clone();
        change(&mut after);
        if after == before {
            return Ok(());
        }
        entries.insert(key.to_string(), after);
        if let Err(e) = save(app, entries) {
            entries.insert(key.to_string(), before);
            return Err(e);
        }
    }
    let _ = app.emit(CHANGED_EVENT, ());
    // The phones' and other PCs' chat list carries the defaults.
    if let Some(state) = app.try_state::<ChatState>() {
        state.changed();
    }
    Ok(())
}

/// On a host with accounts each account has its own defaults (one's "bypass" must not start another's chats).
fn key_for(agent: &str, cwd: &str) -> String {
    match crate::headless::account_of_cwd(cwd) {
        Some(user) => format!("{user}/{agent}"),
        None => agent.to_string(),
    }
}

fn mode_ids(modes: Option<&Value>) -> Vec<String> {
    let list = modes.and_then(|m| m.get("availableModes")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    list.iter().filter_map(|m| m.get("id")?.as_str().map(str::to_string)).collect()
}

impl Chat {
    fn defaults_key(&self) -> String {
        key_for(&self.agent, &self.cwd)
    }

    fn model_ids(&self) -> Vec<String> {
        lock(&self.models).as_ref().map(|m| m.available.iter().map(|c| c.id.clone()).collect()).unwrap_or_default()
    }

    fn current_model(&self) -> Option<String> {
        lock(&self.models).as_ref().map(|m| m.current.clone())
    }

    /// What a new chat of this agent starts with, among what this chat offers: `{ model, mode }`.
    pub(super) fn defaults_json(&self) -> Value {
        let entry = read(&self.app, &self.defaults_key());
        let modes = mode_ids(lock(&self.modes).as_ref());
        json!({ "model": entry.default_model(&self.model_ids()), "mode": entry.default_mode(&modes) })
    }

    /// A brand-new session: notes what the agent starts with by itself, then switches it to the user's defaults.
    /// A setting the agent refuses is logged and left as it is: the composer shows what the chat really runs.
    pub(super) fn apply_defaults(&self) {
        let key = self.defaults_key();
        let (model, mode) = (self.current_model(), lock(&self.current_mode).clone());
        let noted = update(&self.app, &key, |e| {
            // An agent that announced none this time (offline, signed out) says nothing about the next one.
            if model.is_some() { e.base_model = model.clone(); }
            if mode.is_some() { e.base_mode = mode.clone(); }
        });
        if let Err(e) = noted {
            eprintln!("chat {}: could not save the defaults: {e}", self.id);
        }
        let entry = read(&self.app, &key);
        let warn = |what: &str, e: String| eprintln!("chat {}: default {what} not applied: {e}", self.id);
        // In order: the thinking levels follow the model.
        if let Some(wanted) = entry.default_model(&self.model_ids()).filter(|m| model.as_ref() != Some(m)) {
            if let Err(e) = self.set_model(&wanted) { warn("model", e); }
        }
        let on_default = self.current_model() == entry.default_model(&self.model_ids());
        if let Some(wanted) = entry.thought.as_ref().filter(|_| on_default) {
            let differs = lock(&self.thought).as_ref().is_some_and(|t| t.current != *wanted && t.offers(wanted));
            if differs {
                if let Err(e) = self.set_thought(wanted) { warn("thinking level", e); }
            }
        }
        let modes = mode_ids(lock(&self.modes).as_ref());
        if let Some(wanted) = entry.default_mode(&modes).filter(|m| mode.as_ref() != Some(m)) {
            match self.request_mode(&wanted) {
                Ok(_) => {
                    *lock(&self.current_mode) = Some(wanted.clone());
                    let announced = lock(&self.modes).take();
                    *lock(&self.modes) = with_current_mode(announced, Some(wanted.clone()));
                    self.emit(ChatBody::Update { update: json!({ "sessionUpdate": "current_mode_update", "currentModeId": wanted }) });
                }
                Err(e) => warn("mode", e),
            }
        }
    }

    /// `apply_defaults` for a chat that just started, with `started` brought up to date. A resumed session keeps its own.
    pub(super) fn start_with_defaults(&self, started: &mut ChatStarted) {
        if started.loaded {
            return;
        }
        self.apply_defaults();
        started.modes = lock(&self.modes).clone();
        started.models = lock(&self.models).as_ref().map(ChatModels::to_json);
        started.thought = lock(&self.thought).as_ref().map(ThoughtLevels::to_json);
    }

    /// The thinking level has no default of its own in the menus: changed in a chat that runs the default model, it is
    /// the one new chats start with.
    pub(super) fn remember_thought(&self, value: &str) {
        // A delegated child's settings are its parent's business.
        if self.link.is_some() {
            return;
        }
        let key = self.defaults_key();
        let default = read(&self.app, &key).default_model(&self.model_ids());
        if default.is_none() || default != self.current_model() {
            return;
        }
        if let Err(e) = update(&self.app, &key, |e| e.thought = Some(value.to_string())) {
            eprintln!("chat {}: could not save the thinking level: {e}", self.id);
        }
    }
}

/// Makes `value` (one the chat offers) what new chats of its agent start with; `None` goes back to the agent's own.
pub(crate) fn set_chat_default(state: &ChatState, chat_id: &str, kind: &str, value: Option<String>) -> Result<(), String> {
    let chat = state.get(chat_id)?;
    let key = chat.defaults_key();
    let offered = match kind {
        "model" => chat.model_ids(),
        "mode" => mode_ids(lock(&chat.modes).as_ref()),
        _ => return Err(format!("unknown default: {kind}")),
    };
    if let Some(value) = value.as_ref().filter(|v| !offered.contains(v)) {
        return Err(format!("unknown {kind}: {value}"));
    }
    if kind == "mode" {
        return update(&chat.app, &key, |e| e.pin_mode(value));
    }
    let current = chat.current_model();
    let thought = lock(&chat.thought).as_ref().map(|t| t.current.clone());
    update(&chat.app, &key, |e| e.pin_model(value, current.as_deref(), thought, &offered))
}

#[tauri::command]
pub async fn chat_defaults(app: AppHandle, chat_id: String) -> Result<Value, String> {
    crate::blocking(move || Ok(app.state::<ChatState>().get(&chat_id)?.defaults_json())).await
}

#[tauri::command]
pub async fn chat_set_default(app: AppHandle, chat_id: String, kind: String, value: Option<String>) -> Result<(), String> {
    crate::blocking(move || set_chat_default(&app.state::<ChatState>(), &chat_id, &kind, value)).await
}

/// Takes over what older versions kept in the window's own storage (the starred mode, the last model and thinking
/// level used). Never overwrites a choice made here.
#[tauri::command]
pub async fn chat_defaults_import(app: AppHandle, agent: String, model: Option<String>, thought: Option<String>, mode: Option<String>) -> Result<(), String> {
    crate::blocking(move || {
        update(&app, &agent, |e| {
            if !e.has_choice() {
                // "default" was Claude's own row for "no choice".
                e.model = model.filter(|m| m != "default");
                e.thought = thought;
                e.mode = mode;
            }
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn without_a_choice_the_default_follows_the_agent() {
        let mut entry = Entry { base_model: Some("opus".into()), ..Entry::default() };
        let offered = ids(&["opus", "sonnet"]);
        assert_eq!(entry.default_model(&offered).as_deref(), Some("opus"));
        entry.base_model = Some("sonnet".into());
        assert_eq!(entry.default_model(&offered).as_deref(), Some("sonnet"));
        assert_eq!(Entry::default().default_model(&offered), None);
    }

    #[test]
    fn choosing_the_agents_own_model_is_no_pin() {
        let mut entry = Entry { base_model: Some("opus".into()), base_mode: Some("ask".into()), ..Entry::default() };
        let offered = ids(&["opus", "sonnet"]);
        entry.pin_model(Some("sonnet".into()), None, None, &offered);
        assert_eq!(entry.model.as_deref(), Some("sonnet"));
        entry.pin_model(Some("opus".into()), None, None, &offered);
        assert_eq!(entry.model, None);
        entry.pin_mode(Some("plan".into()));
        assert_eq!(entry.mode.as_deref(), Some("plan"));
        entry.pin_mode(Some("ask".into()));
        assert_eq!(entry.mode, None);
    }

    #[test]
    fn the_thinking_level_is_kept_only_with_its_own_model() {
        let mut entry = Entry { base_model: Some("opus".into()), ..Entry::default() };
        let offered = ids(&["opus", "sonnet"]);
        entry.pin_model(Some("sonnet".into()), Some("sonnet"), Some("high".into()), &offered);
        assert_eq!(entry.thought.as_deref(), Some("high"));
        // Starred from a chat that runs another model.
        entry.pin_model(Some("sonnet".into()), Some("opus"), Some("low".into()), &offered);
        assert_eq!(entry.thought, None);
        // Back to the agent's own, from a chat that runs it.
        entry.pin_model(None, Some("opus"), Some("max".into()), &offered);
        assert_eq!((entry.model.as_deref(), entry.thought.as_deref()), (None, Some("max")));
    }

    #[test]
    fn a_choice_the_agent_no_longer_offers_falls_back_to_its_own() {
        let entry = Entry { model: Some("gone".into()), base_model: Some("opus".into()), mode: Some("gone".into()), ..Entry::default() };
        assert_eq!(entry.default_model(&ids(&["opus"])).as_deref(), Some("opus"));
        assert_eq!(entry.default_mode(&ids(&["ask"])), None);
    }
}
