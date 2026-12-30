//! The path a connection uses, in the words the UI shows.

use flowcode_remote_proto::RelaySpec;
use iroh::endpoint::PathList;
use iroh::{Endpoint, RelayUrl, TransportAddr, Watcher};
use serde::Serialize;
use std::net::IpAddr;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RouteKind {
    Direct,
    Relay,
}

/// What network a direct path runs over.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Net {
    Lan,
    Tailscale,
    Internet,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RelayRole {
    /// One of iroh's public relays.
    Public,
    /// The user's own.
    Own,
    /// A public one, while the user's own does not answer.
    Backup,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub kind: RouteKind,
    /// Direct paths only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net: Option<Net>,
    /// Relayed paths only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay: Option<RelayRole>,
    /// The peer's IP address, or the relay's host name.
    pub addr: String,
    pub rtt_ms: u32,
    /// No relay answers this device: the link lives on the direct path alone.
    pub offline: bool,
}

impl Route {
    /// Whether `next` is worth telling the UI: another path, or a clearly different round trip.
    pub fn differs(&self, next: &Route) -> bool {
        let (a, b) = (self.rtt_ms, next.rtt_ms);
        let same_path = Route { rtt_ms: 0, ..self.clone() } == Route { rtt_ms: 0, ..next.clone() };
        !same_path || a.abs_diff(b) > (a / 4).max(5)
    }
}

/// Which network `ip` belongs to, going by its range.
pub fn net_of(ip: IpAddr) -> Net {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if o[0] == 100 && (64..128).contains(&o[1]) {
                Net::Tailscale
            } else if v4.is_private() || v4.is_link_local() || v4.is_loopback() {
                Net::Lan
            } else {
                Net::Internet
            }
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            if s[..3] == [0xfd7a, 0x115c, 0xa1e0] {
                Net::Tailscale
            } else if v6.is_loopback() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 {
                Net::Lan
            } else {
                Net::Internet
            }
        }
    }
}

/// `https://relay.example.org./` as `relay.example.org`.
pub fn relay_host(url: &RelayUrl) -> String {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.').to_string();
    url.port().map_or_else(|| host.clone(), |port| format!("{host}:{port}"))
}

/// Whether a relay currently answers `endpoint` (true while that is still being found out).
pub fn relay_reachable(endpoint: &Endpoint) -> bool {
    let relays = endpoint.home_relay_status().get();
    relays.is_empty() || relays.iter().any(|r| r.is_connected() || r.last_error().is_none())
}

/// The selected path of a connection snapshot; `None` when none is selected. `current` and `next`: the host's own
/// relay, and the one it is about to move to.
pub fn route_of(paths: &PathList<'_>, current: Option<&RelaySpec>, next: Option<&RelaySpec>, offline: bool) -> Option<Route> {
    let path = paths.iter().find(|p| p.is_selected())?;
    let rtt_ms = u32::try_from(path.rtt().as_millis()).unwrap_or(u32::MAX);
    match path.remote_addr() {
        TransportAddr::Relay(url) => {
            let role = if [current, next].into_iter().flatten().any(|spec| crate::relay::url_of(spec).as_ref() == Some(url)) {
                RelayRole::Own
            } else if current.is_some() {
                RelayRole::Backup
            } else {
                RelayRole::Public
            };
            Some(Route { kind: RouteKind::Relay, net: None, relay: Some(role), addr: relay_host(url), rtt_ms, offline: false })
        }
        TransportAddr::Ip(addr) => {
            let ip = addr.ip().to_canonical();
            Some(Route { kind: RouteKind::Direct, net: Some(net_of(ip)), relay: None, addr: ip.to_string(), rtt_ms, offline })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_told_apart_by_range() {
        for (ip, net) in [
            ("192.168.1.20", Net::Lan),
            ("10.0.0.3", Net::Lan),
            ("172.16.4.1", Net::Lan),
            ("172.32.0.1", Net::Internet),
            ("169.254.3.4", Net::Lan),
            ("100.101.12.8", Net::Tailscale),
            ("100.128.0.1", Net::Internet),
            ("100.63.0.1", Net::Internet),
            ("203.0.113.7", Net::Internet),
            ("fe80::1", Net::Lan),
            ("fd12:3456::1", Net::Lan),
            ("fd7a:115c:a1e0::5", Net::Tailscale),
            ("2001:db8::1", Net::Internet),
            ("::ffff:192.168.1.2", Net::Lan),
        ] {
            assert_eq!(net_of(ip.parse().unwrap()), net, "{ip}");
        }
    }

    #[test]
    fn relay_hosts_are_shown_plain() {
        assert_eq!(relay_host(&"https://use1-1.relay.n0.iroh.link./".parse().unwrap()), "use1-1.relay.n0.iroh.link");
        assert_eq!(relay_host(&"https://relay.example.org:8443".parse().unwrap()), "relay.example.org:8443");
    }

    #[test]
    fn small_round_trip_changes_are_not_news() {
        let route = Route { kind: RouteKind::Direct, net: Some(Net::Lan), relay: None, addr: "192.168.1.2".into(), rtt_ms: 4, offline: false };
        assert!(!route.differs(&Route { rtt_ms: 8, ..route.clone() }));
        assert!(route.differs(&Route { rtt_ms: 40, ..route.clone() }));
        assert!(route.differs(&Route { addr: "192.168.1.3".into(), ..route.clone() }));
    }
}
