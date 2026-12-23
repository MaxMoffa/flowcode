//! The screen of a headless pty: a terminal emulator fed with the same output
//! the remote clients get, so a client that opens the tab late can be handed
//! what the screen shows now. On the desktop xterm in the window does this
//! (`snapshotForRemote`); with no window the host keeps its own.

use std::borrow::Cow;
use std::num::NonZeroU16;
use std::time::{Duration, Instant};

pub struct Screen {
    parser: vt100::Parser,
    cols: u16,
    /// `seq` of the last output fed - the snapshot's seq, so a client skips what it already holds.
    seq: u64,
    last_output: Option<Instant>,
}

/// A size the emulator accepts: it refuses 0.
fn nz(n: u16) -> NonZeroU16 {
    NonZeroU16::new(n).unwrap_or(NonZeroU16::MIN)
}

impl Screen {
    /// No scrollback: what a client gets is the visible screen, as `state_formatted` has no history to give.
    pub fn new(cols: u16, rows: u16) -> Self {
        Self { parser: vt100::Parser::new(nz(rows), nz(cols), 0), cols, seq: 0, last_output: None }
    }

    pub fn feed(&mut self, data: &str, seq: u64) {
        self.parser.process(data.as_bytes());
        self.seq = seq;
        self.last_output = Some(Instant::now());
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.cols = cols;
        self.parser.set_size(nz(rows), nz(cols));
    }

    /// The escape sequences that redraw the screen (alternate screen and input modes included) and the
    /// seq they are current to: the same pair the frontend answers a snapshot request with.
    pub fn snapshot(&self) -> (String, u64) {
        (self.parser.screen().state_formatted(), self.seq)
    }

    /// How long the output has been quiet; `None` before the first byte.
    pub fn idle(&self) -> Option<Duration> {
        self.last_output.map(|at| at.elapsed())
    }

    /// The text of the line the cursor is on, trailing blanks trimmed.
    pub fn cursor_line(&self) -> String {
        let screen = self.parser.screen();
        let row = screen.cursor_position().0;
        screen.contents_between(row, 0, row, self.cols).trim_end().to_string()
    }
}

/// What a headless bash prints before each prompt (`PROMPT_COMMAND`, see `pty::spawn`): VS Code's private
/// sequence for the folder, which terminals ignore.
pub const CWD_PROMPT_COMMAND: &str = r#"printf '\033]633;P;Cwd=%s\007' "$PWD""#;

const CWD_PREFIX: &str = "\x1b]633;P;Cwd=";

/// The most of an unfinished sequence kept for the next chunk.
const CWD_CARRY_MAX: usize = 8 * 1024;

/// Finds the folder a shell reports in its output (`CWD_PROMPT_COMMAND`), across chunk boundaries.
#[derive(Default)]
pub struct CwdScanner {
    /// The start of a sequence the last chunk ended in the middle of.
    carry: String,
}

impl CwdScanner {
    /// The folder of the last complete sequence ending in `data`, if any.
    pub fn feed(&mut self, data: &str) -> Option<String> {
        // Ordinary output is searched where it is; only a split sequence is joined.
        let joined = if self.carry.is_empty() {
            Cow::Borrowed(data)
        } else {
            let mut joined = std::mem::take(&mut self.carry);
            joined.push_str(data);
            Cow::Owned(joined)
        };
        let mut rest: &str = &joined;
        let mut last = None;
        while let Some(at) = rest.find('\x1b') {
            rest = &rest[at..];
            let Some(body) = rest.strip_prefix(CWD_PREFIX) else {
                if CWD_PREFIX.starts_with(rest) {
                    self.keep(rest);
                    break;
                }
                rest = &rest[1..];
                continue;
            };
            let Some(end) = body.find(['\x07', '\x1b']) else {
                self.keep(rest);
                break;
            };
            let after = &body[end..];
            if let Some(tail) = after.strip_prefix('\x07').or_else(|| after.strip_prefix("\x1b\\")) {
                last = Some(&body[..end]);
                rest = tail;
            } else if after.len() == 1 {
                // An ESC at the very end: the `\` may be in the next chunk.
                self.keep(rest);
                break;
            } else {
                // Cut off by another sequence.
                rest = after;
            }
        }
        last.map(str::to_string)
    }

    fn keep(&mut self, unfinished: &str) {
        if unfinished.len() <= CWD_CARRY_MAX {
            self.carry = unfinished.to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_redraws_what_was_fed() {
        let mut screen = Screen::new(20, 5);
        screen.feed("hello\r\nworld $ ", 7);
        let (data, seq) = screen.snapshot();
        assert_eq!(seq, 7);
        let mut again = vt100::Parser::new(nz(5), nz(20), 0);
        again.process(data.as_bytes());
        assert_eq!(again.screen().contents(), "hello\nworld $ ");
        assert_eq!(screen.cursor_line(), "world $");
    }

    #[test]
    fn cwd_is_read_whole_and_split_anywhere() {
        for end in ["\x07", "\x1b\\"] {
            let text = format!("out\x1b[1m\x1b]633;P;Cwd=/home/u/caf\u{e9} x{end}$ ");
            assert_eq!(CwdScanner::default().feed(&text).as_deref(), Some("/home/u/caf\u{e9} x"));
            for at in (0..=text.len()).filter(|&i| text.is_char_boundary(i)) {
                let mut scanner = CwdScanner::default();
                let found = scanner.feed(&text[..at]).or_else(|| scanner.feed(&text[at..]));
                assert_eq!(found.as_deref(), Some("/home/u/caf\u{e9} x"), "split at {at}");
            }
            let mut scanner = CwdScanner::default();
            let found: Vec<String> = text.chars().filter_map(|c| scanner.feed(c.encode_utf8(&mut [0; 4]))).collect();
            assert_eq!(found, ["/home/u/caf\u{e9} x"]);
        }
    }

    #[test]
    fn the_last_cwd_of_a_chunk_wins() {
        let mut scanner = CwdScanner::default();
        assert_eq!(scanner.feed("\x1b]633;P;Cwd=/a\x07ls\r\n\x1b]633;P;Cwd=/b\x07").as_deref(), Some("/b"));
        // One cut off by another sequence is not a folder; what follows still counts.
        assert_eq!(scanner.feed("\x1b]633;P;Cwd=/c\x1b[0m\x1b]633;P;Cwd=/d\x07").as_deref(), Some("/d"));
    }

    #[test]
    fn ordinary_and_endless_output_give_no_cwd() {
        let mut scanner = CwdScanner::default();
        assert_eq!(scanner.feed("plain \x1b[31mred\x1b[0m \x1b]0;title\x07"), None);
        assert!(scanner.carry.is_empty());
        assert_eq!(scanner.feed("\x1b]633;P;Cwd=/"), None);
        assert_eq!(scanner.feed(&"a".repeat(CWD_CARRY_MAX)), None);
        assert!(scanner.carry.is_empty());
        assert_eq!(scanner.feed("tail\x07"), None);
    }

    #[test]
    fn resize_keeps_the_cursor_line_readable() {
        let mut screen = Screen::new(20, 5);
        screen.feed("x$ ", 1);
        screen.resize(40, 10);
        assert_eq!(screen.cursor_line(), "x$");
    }
}
