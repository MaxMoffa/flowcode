//! `GET /flow/search?q=&limit=&near=` (contract section 8.4): at most 20 results, from memory, so well inside
//! the 800 ms Flow allows. `near` says which space is on screen; every result here is this space's, so it
//! has nothing to rank by it.

use serde_json::{json, Value};

use super::items::{Item, Kind};
use super::SPACE_ID;

/// The contract's ceiling.
const MAX_RESULTS: usize = 20;
/// A query is cut here (nobody types more; it bounds the work).
const MAX_QUERY: usize = 200;

/// `limit` as asked, held to 1..=20; 20 when missing or not a number.
pub(super) fn clamp_limit(raw: Option<&str>) -> usize {
    raw.and_then(|v| v.trim().parse::<i64>().ok()).filter(|n| *n != 0).map_or(MAX_RESULTS, |n| n.clamp(1, MAX_RESULTS as i64) as usize)
}

/// Lower case with the accents of the languages the app speaks taken off, so `cafe` finds `Café`.
pub(super) fn fold(text: &str) -> String {
    text.chars()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            '\u{e0}'..='\u{e5}' => 'a',
            '\u{e7}' => 'c',
            '\u{e8}'..='\u{eb}' => 'e',
            '\u{ec}'..='\u{ef}' => 'i',
            '\u{f1}' => 'n',
            '\u{f2}'..='\u{f6}' => 'o',
            '\u{f9}'..='\u{fc}' => 'u',
            other => other,
        })
        .collect()
}

/// 1 when the text starts with the term, .8 when a word of it does, .5 when it is inside, 0 when not there.
/// Both are already folded.
fn closeness(text: &str, term: &str) -> f64 {
    if text.starts_with(term) {
        1.0
    } else if text.split(|c: char| !c.is_alphanumeric()).any(|word| word.starts_with(term)) {
        0.8
    } else if text.contains(term) {
        0.5
    } else {
        0.0
    }
}

/// How well an item answers a query: every word of the query has to be found, in the title (full weight) or in
/// what goes with it (the folder, the agent: weighed down); 0 when one is missing.
fn score(item: &Item, terms: &[String]) -> f64 {
    let title = fold(&item.title);
    let extra: Vec<String> = item.extra.iter().map(|e| fold(e)).collect();
    let mut total = 0.0;
    for term in terms {
        let best = extra.iter().map(|e| closeness(e, term) * 0.4).fold(closeness(&title, term), f64::max);
        if best == 0.0 {
            return 0.0;
        }
        total += best;
    }
    // A folder is where things are; the chat or the open tab in it is what one usually wants.
    let weight = if item.kind == Kind::Folder { 0.9 } else { 1.0 };
    total / terms.len() as f64 * weight
}

/// The answer: `{ results: [{ ref, title, detail?, kind, icon?, route, score? }] }`, best first, ties by
/// recency, at most `limit` (and never more than 20). An empty query finds nothing.
pub(super) fn run(items: &[Item], query: &str, limit: usize) -> Value {
    let folded: String = fold(query.trim()).chars().take(MAX_QUERY).collect();
    let terms: Vec<String> = folded.split_whitespace().map(str::to_string).collect();
    if terms.is_empty() {
        return json!({ "results": [] });
    }
    let mut ranked: Vec<(f64, &Item)> = items.iter().map(|i| (score(i, &terms), i)).filter(|(s, _)| *s > 0.0).collect();
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then(b.1.at.cmp(&a.1.at)).then_with(|| a.1.title.cmp(&b.1.title)));
    let results: Vec<Value> = ranked
        .into_iter()
        .take(limit.clamp(1, MAX_RESULTS))
        .map(|(score, item)| {
            let mut result = json!({
                "ref": { "space": SPACE_ID, "id": item.id },
                "title": item.title,
                "kind": item.kind.name(),
                "icon": item.kind.icon(),
                "route": item.route,
                "score": (score * 100.0).round() / 100.0,
            });
            if let Some(detail) = &item.detail {
                result["detail"] = json!(detail);
            }
            result
        })
        .collect();
    json!({ "results": results })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: Kind, id: &str, title: &str, extra: &[&str], at: u64) -> Item {
        Item { kind, id: id.into(), title: title.into(), detail: Some(format!("detail of {title}")), route: format!("/r/{id}"), extra: extra.iter().map(|e| e.to_string()).collect(), at }
    }

    fn sample() -> Vec<Item> {
        vec![
            item(Kind::Chat, "chat:claude:1", "Fix the login page", &["/w/web", "claude"], 10),
            item(Kind::Chat, "chat:codex:2", "Refactor login flow", &["/w/api", "codex"], 30),
            item(Kind::Folder, "folder:aa", "login-service", &["/w/login-service"], 50),
            item(Kind::Tab, "tab:t", "bash", &["/w/web"], 99),
            item(Kind::Chat, "chat:claude:3", "Café menu", &["/w/shop", "claude"], 5),
        ]
    }

    fn ids(result: &Value) -> Vec<String> {
        result["results"].as_array().unwrap().iter().map(|r| r["ref"]["id"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn limits_are_held_to_the_contract() {
        assert_eq!(clamp_limit(None), 20);
        assert_eq!(clamp_limit(Some("5")), 5);
        assert_eq!(clamp_limit(Some("500")), 20);
        assert_eq!(clamp_limit(Some("0")), 20);
        assert_eq!(clamp_limit(Some("-3")), 1);
        assert_eq!(clamp_limit(Some("many")), 20);
    }

    #[test]
    fn results_have_the_shape_of_the_contract() {
        let found = run(&sample(), "login", 20);
        let first = &found["results"][0];
        assert_eq!(first["ref"]["space"], "flowcode");
        for field in ["title", "kind", "icon", "route", "detail"] {
            assert!(first[field].is_string(), "{field}");
        }
        assert!(first["score"].as_f64().is_some_and(|s| s > 0.0 && s <= 1.0));
        assert!(matches!(first["kind"].as_str(), Some("chat" | "tab" | "folder")));
    }

    #[test]
    fn title_beats_folder_and_a_word_start_beats_the_middle() {
        // "login": the folder `login-service` and the chats whose title has the word; the tab only by folder? no.
        let found = ids(&run(&sample(), "login", 20));
        assert_eq!(found.len(), 3);
        // Titles starting with the word rank first; "Refactor login flow" and "Fix the login page" have it
        // as a word (.8); the folder's title starts with it (1.0 * .9).
        assert_eq!(found[0], "folder:aa");
        assert_eq!(found[1], "chat:codex:2", "same score as the other chat, newer first");
        assert_eq!(found[2], "chat:claude:1");
    }

    #[test]
    fn every_word_must_match_and_the_folder_counts_less() {
        assert_eq!(ids(&run(&sample(), "login web", 20)), ["chat:claude:1"]);
        assert!(ids(&run(&sample(), "login nonsense", 20)).is_empty());
        // Found by what goes with the item (the agent, the folder), below a title match.
        let by_folder = ids(&run(&sample(), "shop", 20));
        assert_eq!(by_folder, ["chat:claude:3"]);
        assert_eq!(ids(&run(&sample(), "codex", 20)), ["chat:codex:2"]);
    }

    #[test]
    fn accents_and_case_do_not_matter() {
        assert_eq!(ids(&run(&sample(), "CAFE", 20)), ["chat:claude:3"]);
        assert_eq!(ids(&run(&sample(), "caf\u{e9}", 20)), ["chat:claude:3"]);
        assert_eq!(fold("\u{c0}\u{c8}\u{cc}\u{d2}\u{d9} \u{d1}"), "aeiou n");
    }

    #[test]
    fn the_limit_and_the_empty_query() {
        let many: Vec<Item> = (0..40).map(|i| item(Kind::Chat, &format!("chat:claude:{i}"), &format!("note {i}"), &[], i)).collect();
        assert_eq!(ids(&run(&many, "note", 20)).len(), 20);
        assert_eq!(ids(&run(&many, "note", 3)).len(), 3);
        // Never more than 20, whatever is asked of `run`; at least 1.
        assert_eq!(ids(&run(&many, "note", 1000)).len(), 20);
        assert_eq!(ids(&run(&many, "note", 0)).len(), 1);
        // Same score: the most recent first.
        assert_eq!(ids(&run(&many, "note", 2)), ["chat:claude:39", "chat:claude:38"]);
        for q in ["", "   ", "\t"] {
            assert_eq!(run(&many, q, 20), json!({ "results": [] }));
        }
        assert_eq!(run(&[], "x", 20), json!({ "results": [] }));
        // A huge query is cut, not refused.
        assert!(ids(&run(&many, &"note ".repeat(1000), 20)).len() <= 20);
    }
}
