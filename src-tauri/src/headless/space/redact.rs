//! Nothing secret leaves in an answer of `/flow/*` (contract section 5): the text an agent wrote (a tool's title
//! may be a whole command line) is cleaned before it is shown to Flow. Known secrets (the space key, which is
//! also the MCP bearer) are cut out by value, anything that looks like a token by shape.

use std::sync::OnceLock;

pub(super) const HIDDEN: &str = "[hidden]";

/// Prefixes of the tokens services hand out; a run that starts with one and holds a digit is a token.
const PREFIXES: &[&str] = &["sk-", "sk_", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "glpat-", "xox", "xapp-", "AKIA", "ASIA", "AIza", "eyJ", "pk_live", "rk_live"];

/// The space key, remembered when a `/flow/*` call is let through: the answers hide it wherever it shows up.
static KEY: OnceLock<String> = OnceLock::new();

pub(super) fn remember_key(key: &str) {
    let _ = KEY.set(key.to_string());
}

/// The values to cut out by name: today the space key only.
pub(super) fn known() -> Vec<&'static str> {
    KEY.get().map(String::as_str).into_iter().collect()
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '+')
}

fn looks_secret(run: &str) -> bool {
    let has_digit = run.chars().any(|c| c.is_ascii_digit());
    let has_letter = run.chars().any(|c| c.is_ascii_alphabetic());
    if !has_digit || !has_letter {
        return false;
    }
    if run.len() >= 12 && PREFIXES.iter().any(|p| run.starts_with(p)) {
        return true;
    }
    // A long run of mixed characters: hex, base64, a random id. Words and file names repeat their letters.
    run.len() >= 24 && run.chars().collect::<std::collections::HashSet<_>>().len() >= 10
}

/// `text` with the known secrets and everything shaped like a token replaced by `[hidden]`.
pub(super) fn scrub(text: &str, secrets: &[&str]) -> String {
    let mut text = text.to_string();
    for secret in secrets.iter().filter(|s| s.len() >= 4) {
        text = text.replace(secret, HIDDEN);
    }
    let mut out = String::with_capacity(text.len());
    let mut run = String::new();
    let mut after_bearer = false;
    let flush = |run: &mut String, out: &mut String, after_bearer: &mut bool| {
        if run.is_empty() {
            return;
        }
        let hide = looks_secret(run) || (*after_bearer && run.len() >= 6);
        *after_bearer = run.eq_ignore_ascii_case("bearer");
        out.push_str(if hide { HIDDEN } else { run });
        run.clear();
    };
    for c in text.chars() {
        if is_token_char(c) {
            run.push(c);
        } else {
            flush(&mut run, &mut out, &mut after_bearer);
            // A space between "Bearer" and its token keeps the state; anything else ends it.
            if !c.is_whitespace() {
                after_bearer = false;
            }
            out.push(c);
        }
    }
    flush(&mut run, &mut out, &mut after_bearer);
    out
}

/// One line, at most `max` characters: whitespace collapsed, a cut marked with an ellipsis.
pub(super) fn clip(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= max {
        return line;
    }
    let mut cut: String = line.chars().take(max.saturating_sub(1)).collect();
    cut.push('\u{2026}');
    cut
}

/// `scrub`, then `clip`: what an agent's words become on their way to Flow.
pub(super) fn clean(text: &str, max: usize, secrets: &[&str]) -> String {
    clip(&scrub(text, secrets), max)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_secrets_and_token_shapes_are_hidden() {
        let key = "s3cret-key";
        assert_eq!(scrub("curl -H 'x: s3cret-key' now", &[key]), "curl -H 'x: [hidden]' now");
        for token in ["sk-ant-api03-AbCdEfGh1234567890", "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "AKIAIOSFODNN7EXAMPLE1", "eyJhbGciOiJIUzI1NiJ9", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"] {
            let out = scrub(&format!("export TOKEN={token} && run"), &[]);
            assert!(!out.contains(token), "{token}: {out}");
            assert!(out.contains("export TOKEN=[hidden] && run"), "{out}");
        }
        assert_eq!(scrub("Authorization: Bearer abcdef", &[]), "Authorization: Bearer [hidden]");
    }

    #[test]
    fn ordinary_text_survives() {
        for text in ["Run `cargo test --lib headless` in src-tauri/src", "Edit /home/me/projects/flowcode/README.md", "Dockerfile.backend", "sk-learn", "the 2 failing tests of version 0.47.0"] {
            assert_eq!(scrub(text, &["s3cret-key"]), text);
        }
    }

    #[test]
    fn clip_makes_one_short_line() {
        assert_eq!(clip("  a\n b\t c ", 20), "a b c");
        assert_eq!(clip("abcdefghij", 5), "abcd\u{2026}");
        assert_eq!(clean("echo s3cret-key   now", 40, &["s3cret-key"]), "echo [hidden] now");
    }
}
