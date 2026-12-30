//! Reconnect timing: how often the link is pinged, when it counts as dead,
//! and how long to wait between redials.

use std::time::Duration;

pub(crate) const PING_EVERY: Duration = Duration::from_secs(20);
/// Pongs answer our pings, so 60 s of total silence means the link is dead
/// even though QUIC has not noticed yet. (The QUIC idle timeout is 90 s, see
/// `link::IDLE_TIMEOUT`, so this timer always fires first.)
pub(crate) const DEAD_AFTER: Duration = Duration::from_secs(60);
/// Foreground liveness is independent of QUIC's longer background tolerance.
pub(crate) const FOREGROUND_PING_EVERY: Duration = Duration::from_secs(5);
pub(crate) const FOREGROUND_DEAD_AFTER: Duration = Duration::from_secs(15);
/// A link that dies sooner than this after coming online counts as a failed
/// attempt for the backoff (a desktop that accepts and immediately hangs up
/// must not be redialed once a second forever).
pub(crate) const STABLE_AFTER: Duration = Duration::from_secs(10);
/// After this many consecutive failed dials the iroh endpoint is rebuilt:
/// its sockets may be bound to a network that no longer exists. (PC to PC; the
/// phone uses `should_rebuild_endpoint`.)
#[allow(dead_code)] // desktop only
pub(crate) const REBUILD_ENDPOINT_EVERY: u32 = 2;
/// Same, while the app is hidden: rebuilding an endpoint wakes the radio, and
/// nobody is waiting for the answer.
pub(crate) const HIDDEN_REBUILD_ENDPOINT_EVERY: u32 = 10;
/// Whether the phone starts the next dial on a fresh endpoint. `reused`: the dial
/// that just failed ran on an endpoint from before it. Such an endpoint may hold
/// dead sockets and a dead relay connection (Android froze the app, the network
/// went away), which iroh notices late: one failure is enough. A failure on a
/// fresh endpoint says nothing against it, so the next dial keeps it.
pub(crate) fn should_rebuild_endpoint(failures: u32, visible: bool, reused: bool) -> bool {
    if failures == 0 {
        false
    } else if visible {
        reused
    } else {
        failures.is_multiple_of(HIDDEN_REBUILD_ENDPOINT_EVERY)
    }
}

/// Hidden and offline for this long (a PC that went to sleep): stop dialing
/// until the app is visible again or the network changes.
pub(crate) const HIDDEN_GIVE_UP_AFTER: Duration = Duration::from_secs(30 * 60);

/// Reconnect delay while hidden with the background mode keeping the link
/// wanted: 1, 2, 4, 8, 16, 32 and then 60 s.
pub(crate) fn hidden_backoff_delay(failures: u32) -> Duration {
    let exp = failures.saturating_sub(1).min(6);
    Duration::from_secs((1u64 << exp).min(60))
}

/// Reconnect delay after `failures` consecutive failures (>= 1): 1, 2, 4, 8 s
/// and then 8 s. Kept low on purpose: someone is looking at the phone. With
/// the app hidden and nothing keeping it alive (`idle`) nobody is, so it
/// goes on to 16 and then 30 s to spare the battery.
pub(crate) fn backoff_delay(failures: u32, idle: bool) -> Duration {
    let exp = failures.saturating_sub(1).min(if idle { 5 } else { 3 });
    Duration::from_secs((1u64 << exp).min(if idle { 30 } else { 8 }))
}

/// Failure count after a link that was online for `lived` ended: a link that
/// held is a fresh start; one that died at once keeps counting.
pub(crate) fn failures_after_link(failures: u32, lived: Duration) -> u32 {
    if lived >= STABLE_AFTER {
        1
    } else {
        failures + 1
    }
}

/// A stable foreground session gets one immediate redial, just like launch.
/// Failed dials and short-lived links still back off; hidden links save battery.
pub(crate) fn retry_after_link(failures: u32, lived: Duration, visible: bool, idle: bool) -> (u32, Duration) {
    if visible && lived >= STABLE_AFTER {
        (0, Duration::ZERO)
    } else {
        let failures = failures_after_link(failures, lived);
        (failures, backoff_delay(failures, idle))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stable_foreground_links_redial_immediately_but_flapping_links_back_off() {
        assert_eq!(retry_after_link(7, STABLE_AFTER, true, false), (0, Duration::ZERO));
        assert_eq!(retry_after_link(3, Duration::from_secs(2), true, false), (4, Duration::from_secs(8)));
        assert_eq!(retry_after_link(7, STABLE_AFTER, false, true), (1, Duration::from_secs(1)));
        // A hidden app with background mode enabled still avoids immediate redials.
        assert_eq!(retry_after_link(7, STABLE_AFTER, false, false), (1, Duration::from_secs(1)));
    }

    #[test]
    fn a_failed_dial_on_a_reused_endpoint_rebuilds_it_at_once() {
        assert!(!should_rebuild_endpoint(0, true, true));
        assert!(should_rebuild_endpoint(1, true, true));
        assert!(!should_rebuild_endpoint(1, true, false));
        assert!(should_rebuild_endpoint(2, true, true));
        // Hidden: rarely, to spare the radio.
        assert!(!should_rebuild_endpoint(1, false, true));
        assert!(should_rebuild_endpoint(10, false, true));
    }

    #[test]
    fn backoff_doubles_up_to_eight_seconds() {
        let secs: Vec<u64> = (0..7).map(|f| backoff_delay(f, false).as_secs()).collect();
        assert_eq!(secs, [1, 1, 2, 4, 8, 8, 8]);
        let idle: Vec<u64> = (0..8).map(|f| backoff_delay(f, true).as_secs()).collect();
        assert_eq!(idle, [1, 1, 2, 4, 8, 16, 30, 30]);
    }

    #[test]
    fn hidden_backoff_tops_at_a_minute() {
        let secs: Vec<u64> = (0..9).map(|f| hidden_backoff_delay(f).as_secs()).collect();
        assert_eq!(secs, [1, 1, 2, 4, 8, 16, 32, 60, 60]);
    }

    #[test]
    fn a_link_that_dies_at_once_keeps_the_backoff_growing() {
        assert_eq!(failures_after_link(3, Duration::from_secs(2)), 4);
        assert_eq!(failures_after_link(3, Duration::from_secs(600)), 1);
    }
}
