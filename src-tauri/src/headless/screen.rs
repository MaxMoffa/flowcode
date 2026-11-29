//! The screen of a headless pty: a terminal emulator fed with the same output
//! the remote clients get, so a client that opens the tab late can be handed
//! what the screen shows now. On the desktop xterm in the window does this
//! (`snapshotForRemote`); with no window the host keeps its own.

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
    fn resize_keeps_the_cursor_line_readable() {
        let mut screen = Screen::new(20, 5);
        screen.feed("x$ ", 1);
        screen.resize(40, 10);
        assert_eq!(screen.cursor_line(), "x$");
    }
}
