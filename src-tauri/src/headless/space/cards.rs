//! `manifest.widgets` and `GET /flow/cards?widget=&size=` (contract section 8.1): small widgets for Flow's Home,
//! written as a tree of the closed `WNode` vocabulary (at most 3 levels, 40 nodes), never HTML. Looks come from
//! the theme: only tones and styles are named here. None is an Android widget: its content sits on a launcher in
//! sight of anyone holding the phone.
//!
//! Three widgets: how many agents work (s), the newest chats with a tap to open each (m), the usage quotas of
//! the 5 hour and week windows (l).

use flowcode_remote_proto::UsageItem;
use flowcode_shared::i18n::tr;
use serde_json::{json, Value};

use super::clock::iso;
use super::items::{base_name, Item};
use super::live::LiveChat;
use super::redact::clean;
use crate::chat::ChatStatus;

pub(super) struct Widget {
    pub id: &'static str,
    pub title: &'static str,
    pub sizes: &'static [&'static str],
    /// Seconds the content stays good.
    pub ttl: u64,
}

pub(super) const WIDGETS: &[Widget] = &[
    Widget { id: "agents-active", title: "Agenti attivi", sizes: &["s"], ttl: 60 },
    Widget { id: "recent-sessions", title: "Sessioni recenti", sizes: &["m"], ttl: 300 },
    Widget { id: "usage-limits", title: "Limiti e uso", sizes: &["l"], ttl: 300 },
];

/// How many sessions the middle widget lists (the contract's most for s and m).
pub(super) const RECENT_MAX: usize = 5;
/// How many usage readings the large widget draws: two bars each keep it within 40 nodes.
const USAGE_MAX: usize = 3;

/// `manifest.widgets`.
pub(super) fn decls() -> Value {
    WIDGETS.iter().map(|w| json!({ "id": w.id, "title": w.title, "sizes": w.sizes, "android": false, "ttl": w.ttl })).collect::<Vec<_>>().into()
}

/// What `GET /flow/cards` was asked for, checked against what the manifest declares.
#[derive(Debug, PartialEq)]
pub(super) enum Refusal {
    /// No `widget` parameter, or a size this widget does not have.
    BadRequest(&'static str),
    /// A widget the manifest does not declare.
    Unknown,
}

pub(super) fn resolve(widget: &str, size: Option<&str>) -> Result<(&'static Widget, &'static str), Refusal> {
    if widget.is_empty() {
        return Err(Refusal::BadRequest("`widget` is missing"));
    }
    let found = WIDGETS.iter().find(|w| w.id == widget).ok_or(Refusal::Unknown)?;
    match size {
        None | Some("") => Ok((found, found.sizes[0])),
        Some(size) => found.sizes.iter().find(|s| **s == size).map(|s| (found, *s)).ok_or(Refusal::BadRequest("this widget has no such size")),
    }
}

/// What the widgets are drawn from.
pub(super) struct Inputs<'a> {
    pub chats: &'a [LiveChat],
    pub recent: &'a [Item],
    pub usage: &'a [UsageItem],
    pub now: u64,
}

pub(super) fn answer(widget: &Widget, size: &str, input: &Inputs, secrets: &[&str]) -> Value {
    let root = match widget.id {
        "agents-active" => agents_active(input.chats),
        "recent-sessions" => recent_sessions(input.recent, secrets),
        _ => usage_limits(input.usage, input.chats, secrets),
    };
    json!({ "id": widget.id, "size": size, "ttl": widget.ttl, "root": root, "updated": iso(input.now) })
}

fn agents_active(chats: &[LiveChat]) -> Value {
    let waiting = chats.iter().filter(|c| c.watch.status == ChatStatus::Waiting).count();
    let working = chats.iter().filter(|c| c.watch.status == ChatStatus::Busy).count() + waiting;
    let tone = if waiting > 0 {
        "warn"
    } else if working > 0 {
        "acc"
    } else {
        "mute"
    };
    let caption = if waiting > 0 {
        format!("{waiting} {}", tr("in attesa di te", "waiting for you"))
    } else if working > 0 {
        tr("agenti al lavoro", "agents working").to_string()
    } else {
        tr("nessun agente attivo", "no agent active").to_string()
    };
    json!({ "t": "col", "gap": 0, "children": [
        { "t": "value", "text": working.to_string(), "tone": tone },
        { "t": "text", "text": caption, "style": "caption", "tone": tone, "lines": 1 },
    ] })
}

fn recent_sessions(recent: &[Item], secrets: &[&str]) -> Value {
    let title = json!({ "t": "text", "text": tr("Sessioni recenti", "Recent sessions"), "style": "title", "lines": 1 });
    let items: Vec<Value> = recent
        .iter()
        .take(RECENT_MAX)
        .map(|item| {
            // `extra` of a chat is [folder, agent].
            let folder = item.extra.first().map(|cwd| base_name(cwd)).unwrap_or_default();
            let agent = item.extra.get(1).cloned().unwrap_or_default();
            let note = [agent, folder].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ");
            json!({ "label": clean(&item.title, 60, secrets), "note": clean(&note, 60, secrets), "tap": { "route": item.route } })
        })
        .collect();
    let body = if items.is_empty() { json!({ "t": "empty", "text": tr("Nessuna sessione salvata", "No saved session") }) } else { json!({ "t": "list", "items": items }) };
    json!({ "t": "col", "gap": 1, "children": [title, body] })
}

/// The windows of a usage reading that are quotas: the 5 hour one and the week's.
fn quota_rows(usage: &[UsageItem], secrets: &[&str]) -> Vec<Value> {
    let mut rows = Vec::new();
    for item in usage.iter().take(USAGE_MAX) {
        for metric in &item.metrics {
            let window = match metric.kind.as_str() {
                "session" => "5h",
                "week" => tr("settimana", "week"),
                _ => continue,
            };
            let Some(percent) = metric.percent.filter(|p| p.is_finite()) else { continue };
            let used = (percent * 100.0).clamp(0.0, 100.0).round();
            let mut label = format!("{} \u{b7} {window}", item.label);
            if let Some(resets) = metric.resets.as_deref().filter(|r| !r.trim().is_empty()) {
                label = format!("{label} \u{b7} {resets}");
            }
            rows.push(json!({ "t": "row", "gap": 1, "children": [
                { "t": "text", "text": clean(&label, 60, secrets), "style": "caption", "lines": 1 },
                { "t": "bar", "value": used, "max": 100, "tone": if used >= 80.0 { "warn" } else { "acc" } },
            ] }));
        }
    }
    rows
}

fn usage_limits(usage: &[UsageItem], chats: &[LiveChat], secrets: &[&str]) -> Value {
    let mut children = vec![json!({ "t": "text", "text": tr("Limiti e uso", "Limits and usage"), "style": "title", "lines": 1 })];
    let rows = quota_rows(usage, secrets);
    if rows.is_empty() {
        children.push(json!({ "t": "empty", "text": tr("Nessun dato d'uso su questo host", "No usage data on this host") }));
    }
    children.extend(rows);
    let at_limit = chats.iter().filter(|c| c.watch.error.as_ref().is_some_and(|e| e.limit)).count();
    if at_limit > 0 {
        children.push(json!({ "t": "chip", "text": format!("{at_limit} {}", tr("chat al limite", "chats at the limit")), "tone": "warn" }));
    }
    json!({ "t": "col", "gap": 1, "children": children })
}

#[cfg(test)]
mod tests {
    use super::super::items::Kind;
    use super::super::live::fake::chat;
    use super::*;
    use crate::chat::ErrorNote;
    use flowcode_remote_proto::UsageMetric;

    const TONES: &[&str] = &["acc", "ok", "warn", "mute"];
    const STYLES: &[&str] = &["title", "body", "caption", "mono", "pixel"];

    /// The contract's limits and vocabulary (section 8.1 and check 7): a violation says where.
    pub(in crate::headless::space) fn check_tree(root: &Value, size: &str) -> Result<(), String> {
        fn walk(node: &Value, depth: usize, nodes: &mut usize, buttons: &mut usize, size: &str) -> Result<(), String> {
            *nodes += 1;
            if depth > 3 {
                return Err("deeper than 3 levels".into());
            }
            let tone = |v: &Value| match v.get("tone") {
                Some(t) if !TONES.iter().any(|k| t == k) => Err(format!("tone {t}")),
                _ => Ok(()),
            };
            tone(node)?;
            match node["t"].as_str().ok_or("a node without t")? {
                "col" | "row" => {
                    for child in node["children"].as_array().ok_or("a col without children")? {
                        walk(child, depth + 1, nodes, buttons, size)?;
                    }
                }
                "text" => {
                    node["text"].as_str().ok_or("text without text")?;
                    if let Some(style) = node.get("style") {
                        if !STYLES.iter().any(|s| style == s) {
                            return Err(format!("style {style}"));
                        }
                    }
                    if node.get("lines").is_some_and(|l| ![1, 2, 3].iter().any(|n| l == n)) {
                        return Err("lines".into());
                    }
                }
                "value" | "chip" | "empty" => {
                    node["text"].as_str().ok_or("without text")?;
                }
                "list" => {
                    let items = node["items"].as_array().ok_or("list without items")?;
                    let most = if size == "l" { 8 } else { 5 };
                    if items.len() > most {
                        return Err(format!("{} list items", items.len()));
                    }
                    for item in items {
                        item["label"].as_str().ok_or("item without label")?;
                        if let Some(dot) = item.get("dot") {
                            tone(&json!({ "tone": dot }))?;
                        }
                        if let Some(tap) = item.get("tap") {
                            let route = tap.get("route").and_then(Value::as_str);
                            let need = tap.get("need").and_then(Value::as_str);
                            if !route.is_some_and(|r| r.starts_with('/')) && !need.is_some_and(|n| n.starts_with("/flow/needs/")) {
                                return Err(format!("tap {tap}"));
                            }
                        }
                    }
                }
                "bar" => {
                    let (value, max) = (node["value"].as_f64().ok_or("bar value")?, node["max"].as_f64().ok_or("bar max")?);
                    if !(max > 0.0 && (0.0..=max).contains(&value)) {
                        return Err(format!("bar {value}/{max}"));
                    }
                }
                "button" => {
                    *buttons += 1;
                }
                other => return Err(format!("unknown node {other}")),
            }
            Ok(())
        }
        let (mut nodes, mut buttons) = (0, 0);
        walk(root, 1, &mut nodes, &mut buttons, size)?;
        if nodes > 40 {
            return Err(format!("{nodes} nodes"));
        }
        if buttons > 2 {
            return Err(format!("{buttons} buttons"));
        }
        Ok(())
    }

    fn metric(kind: &str, percent: Option<f64>, resets: Option<&str>) -> UsageMetric {
        UsageMetric { kind: kind.into(), label: None, percent, resets: resets.map(str::to_string), command: None, period: None, cost: None, tokens: None, sessions: None }
    }

    fn reading(label: &str, metrics: Vec<UsageMetric>) -> UsageItem {
        UsageItem { plugin_id: "claude".into(), label: label.into(), profile: None, profile_name: None, profile_color: None, metrics }
    }

    fn saved(n: usize) -> Vec<Item> {
        (0..n)
            .map(|i| Item { kind: Kind::Chat, id: format!("chat:claude:s{i}"), title: format!("Chat {i}"), detail: None, route: format!("/chat/claude/s{i}"), extra: vec![format!("/w/proj{i}"), "claude".into()], at: 100 - i as u64 })
            .collect()
    }

    fn input<'a>(chats: &'a [LiveChat], recent: &'a [Item], usage: &'a [UsageItem]) -> Inputs<'a> {
        Inputs { chats, recent, usage, now: 1_700_000_000_000 }
    }

    #[test]
    fn the_manifest_declares_three_widgets_none_on_android() {
        let decl = decls();
        let list = decl.as_array().unwrap();
        assert_eq!(list.iter().map(|w| (w["id"].as_str().unwrap(), w["sizes"].clone())).collect::<Vec<_>>(), [("agents-active", json!(["s"])), ("recent-sessions", json!(["m"])), ("usage-limits", json!(["l"]))]);
        for w in list {
            assert_eq!(w["android"], false);
            let id = w["id"].as_str().unwrap();
            assert!((1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'));
        }
    }

    #[test]
    fn requests_are_checked_against_the_declaration() {
        assert_eq!(resolve("agents-active", Some("s")).map(|(w, s)| (w.id, s)), Ok(("agents-active", "s")));
        // No size: the widget's first.
        assert_eq!(resolve("usage-limits", None).map(|(_, s)| s), Ok("l"));
        assert_eq!(resolve("usage-limits", Some("")).map(|(_, s)| s), Ok("l"));
        assert!(matches!(resolve("agents-active", Some("l")), Err(Refusal::BadRequest(_))));
        assert!(matches!(resolve("", Some("s")), Err(Refusal::BadRequest(_))));
        assert_eq!(resolve("nope", Some("s")).map(|_| ()), Err(Refusal::Unknown));
    }

    #[test]
    fn every_widget_answers_every_size_it_declares_within_the_limits() {
        let mut waiting = chat("c1", "claude", "/w/a", ChatStatus::Waiting);
        waiting.watch.error = Some(ErrorNote { message: "limit".into(), limit: true, at: 1 });
        let chats = vec![waiting, chat("c2", "codex", "/w/b", ChatStatus::Busy), chat("c3", "claude", "/w/c", ChatStatus::Idle)];
        let recent = saved(9);
        let usage = vec![
            reading("Claude", vec![metric("session", Some(0.42), Some("resets 6pm")), metric("week", Some(0.91), None), metric("month", Some(0.1), None)]),
            reading("Codex", vec![metric("session", Some(2.5), None), metric("week", None, None)]),
            reading("Cline", vec![metric("week", Some(0.0), None)]),
            reading("Fourth", vec![metric("week", Some(0.5), None)]),
        ];
        for (chats, recent, usage) in [(&chats[..], &recent[..], &usage[..]), (&[][..], &[][..], &[][..])] {
            for widget in WIDGETS {
                for size in widget.sizes {
                    let body = answer(widget, size, &input(chats, recent, usage), &[]);
                    assert_eq!((body["id"].as_str(), body["size"].as_str(), body["ttl"].as_u64()), (Some(widget.id), Some(*size), Some(widget.ttl)));
                    assert_eq!(body["updated"], "2023-11-14T22:13:20Z");
                    check_tree(&body["root"], size).unwrap_or_else(|e| panic!("{} {size}: {e}", widget.id));
                }
            }
        }
    }

    #[test]
    fn agents_active_counts_the_working_and_tones_the_waiting() {
        let tree = |chats: &[LiveChat]| agents_active(chats);
        let busy = tree(&[chat("a", "claude", "/x", ChatStatus::Busy), chat("b", "claude", "/y", ChatStatus::Idle)]);
        assert_eq!((busy["children"][0]["text"].as_str(), busy["children"][0]["tone"].as_str()), (Some("1"), Some("acc")));
        let waiting = tree(&[chat("a", "claude", "/x", ChatStatus::Busy), chat("b", "claude", "/y", ChatStatus::Waiting)]);
        assert_eq!((waiting["children"][0]["text"].as_str(), waiting["children"][0]["tone"].as_str()), (Some("2"), Some("warn")));
        let none = tree(&[chat("a", "claude", "/x", ChatStatus::Exited)]);
        assert_eq!((none["children"][0]["text"].as_str(), none["children"][0]["tone"].as_str()), (Some("0"), Some("mute")));
    }

    #[test]
    fn recent_sessions_lists_five_with_a_tap_each() {
        let tree = recent_sessions(&saved(9), &[]);
        let items = tree["children"][1]["items"].as_array().unwrap();
        assert_eq!(items.len(), 5);
        assert_eq!(items[0]["label"], "Chat 0");
        assert_eq!(items[0]["note"], "claude \u{b7} proj0");
        assert_eq!(items[0]["tap"]["route"], "/chat/claude/s0");
        assert_eq!(recent_sessions(&[], &[])["children"][1]["t"], "empty");
    }

    #[test]
    fn usage_limits_draws_a_bar_per_quota_and_skips_what_is_not_one() {
        let usage = vec![reading("Claude", vec![metric("session", Some(0.42), Some("resets 6pm")), metric("week", Some(0.91), None), metric("month", Some(0.3), None), metric("session", None, None)])];
        let tree = usage_limits(&usage, &[], &[]);
        let bars: Vec<_> = tree["children"].as_array().unwrap().iter().filter(|n| n["t"] == "row").map(|row| (row["children"][0]["text"].as_str().unwrap().to_string(), row["children"][1]["value"].as_f64().unwrap(), row["children"][1]["tone"].as_str().unwrap().to_string())).collect();
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0], ("Claude \u{b7} 5h \u{b7} resets 6pm".to_string(), 42.0, "acc".to_string()));
        assert_eq!((bars[1].1, bars[1].2.as_str()), (91.0, "warn"));
        // Nothing published: it says so rather than drawing empty bars.
        assert!(usage_limits(&[], &[], &[])["children"].as_array().unwrap().iter().any(|n| n["t"] == "empty"));
        // A quota over 100% is held to the bar's scale.
        let over = usage_limits(&[reading("X", vec![metric("week", Some(7.0), None)])], &[], &[]);
        assert_eq!(over["children"][1]["children"][1]["value"], 100.0);
    }

    #[test]
    fn the_checker_catches_what_it_is_for() {
        let deep = json!({ "t": "col", "children": [{ "t": "col", "children": [{ "t": "col", "children": [{ "t": "empty", "text": "x" }] }] }] });
        assert!(check_tree(&deep, "s").is_err());
        let many = json!({ "t": "col", "children": (0..40).map(|_| json!({ "t": "empty", "text": "x" })).collect::<Vec<_>>() });
        assert!(check_tree(&many, "s").is_err());
        assert!(check_tree(&json!({ "t": "chip", "text": "x", "tone": "red" }), "s").is_err());
        assert!(check_tree(&json!({ "t": "list", "items": (0..6).map(|i| json!({ "label": i.to_string() })).collect::<Vec<_>>() }), "m").is_err());
        assert!(check_tree(&json!({ "t": "bar", "value": 5, "max": 4 }), "s").is_err());
        assert!(check_tree(&json!({ "t": "list", "items": [{ "label": "a", "tap": { "route": "https://x" } }] }), "m").is_err());
    }
}
