//! The phone's side of the protocol: dial the desktop over iroh and run the
//! handshake. Free of Tauri so the smoke example drives exactly the code the
//! app uses.

use flowcode_remote_net::{lan, relay, route, Route};
use flowcode_remote_proto::{read_frame, write_frame, ClientMsg, FrameError, RelaySpec, ServerMsg, ALPN};
use iroh::endpoint::{presets, Connection, QuicTransportConfig, RecvStream, SendStream};
use iroh::{Endpoint, EndpointAddr, RelayUrl, SecretKey, TransportAddr};
use iroh_tickets::endpoint::EndpointTicket;
use std::net::SocketAddr;
use std::str::FromStr;
use std::time::{Duration, Instant};

/// A phone user is watching the spinner: 12 s is enough for a relay round trip
/// plus hole punching, and failing sooner lets the (short) backoff retry.
pub(crate) const DIAL_TIMEOUT: Duration = Duration::from_secs(12);
/// The first dial after a recovery, on an endpoint from before it: the endpoint
/// may be dead, and giving up sooner lets the retry go out on a fresh one while
/// the user is still looking.
pub(crate) const FIRST_DIAL_TIMEOUT: Duration = Duration::from_secs(6);
/// The first dial on a fresh endpoint: nothing stale to give up on, and it also
/// has to reach the relay first, so a slow network gets more time.
pub(crate) const FRESH_DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// How long a dial may take after `failures` failed ones; `reused`: on an
/// endpoint that already existed.
pub(crate) fn dial_timeout(failures: u32, reused: bool) -> Duration {
    match (failures, reused) {
        (0, true) => FIRST_DIAL_TIMEOUT,
        (0, false) => FRESH_DIAL_TIMEOUT,
        _ => DIAL_TIMEOUT,
    }
}
/// QUIC idle timeout. iroh sends keep-alives every 5 s by default, so this only
/// fires when the path is really dead; it must stay above the app's 60 s
/// silence timer (`DEAD_AFTER`), otherwise QUIC would drop a link the app
/// still considers healthy (iroh's default is 30 s).
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const KEEP_ALIVE: Duration = Duration::from_secs(25);
/// The server gives each pre-auth step (QUIC handshake, stream, first frame)
/// 10 s (`AUTH_TIMEOUT` in the desktop's remote.rs); waiting a bit longer for
/// its answer covers a slow relay path.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// A `pair` also waits for the user to confirm on the desktop (up to 60 s).
const PAIR_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(75);

/// Owns the transport through authentication and the returned session, including
/// cancellation before `serve` starts. Keeping a cloned handle does not keep it open.
struct ConnectionGuard(Connection);

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.close(0u32.into(), b"link dropped");
    }
}

/// An open, handshaken connection. Its guard closes the QUIC connection when
/// the session is dropped, even if another connection handle is still held.
pub struct Session {
    _guard: ConnectionGuard,
    pub endpoint: Endpoint,
    pub conn: Connection,
    pub send: SendStream,
    pub recv: RecvStream,
    pub host_name: String,
    pub device_name: String,
    /// What the desktop said about itself in `ready` (empty/None from an old one).
    pub app_version: Option<String>,
    pub proto: Option<u32>,
    pub caps: Vec<String>,
    /// Who the connection is on a host with accounts (`ready.user`).
    pub user: Option<flowcode_remote_proto::ReadyUser>,
    /// Set only when this handshake was a `pair`.
    pub token: Option<String>,
}

#[derive(Debug)]
pub enum LinkError {
    /// The desktop refused us for good (bad code/token, revoked): retrying is
    /// pointless.
    Fatal(String),
    /// Anything transient: network down, desktop asleep, timeout.
    Transient(String),
}

impl LinkError {
    pub fn message(&self) -> &str {
        match self {
            LinkError::Fatal(m) | LinkError::Transient(m) => m,
        }
    }
}

pub async fn bind(key: SecretKey) -> Result<Endpoint, String> {
    let mut transport = QuicTransportConfig::builder();
    // Out of range cannot happen for 90 s; fall back to iroh's default if it did.
    if let Ok(idle) = IDLE_TIMEOUT.try_into() {
        transport = transport.max_idle_timeout(Some(idle));
    }
    // iroh's 5 s connection keep-alive wakes the radio all day in the background;
    // the foreground pings every 5 s itself (`FOREGROUND_PING_EVERY`), and 25 s
    // is still well under the idle timeout. (The per-path keep-alive cannot be
    // raised above 5 s: iroh ignores larger values.)
    transport = transport.keep_alive_interval(KEEP_ALIVE);
    let endpoint = Endpoint::builder(presets::N0)
        .secret_key(key)
        .transport_config(transport.build())
        .bind()
        .await
        .map_err(|e| format!("cannot start the network endpoint: {e}"))?;
    lan::Find::install(&endpoint);
    Ok(endpoint)
}

/// Opens the stream and runs the handshake with `first` (a `pair` or `auth`
/// message), returning once the desktop says `ready`.
pub async fn handshake(endpoint: &Endpoint, node: &str, first: ClientMsg) -> Result<Session, LinkError> {
    handshake_with(endpoint, node, &[], DIAL_TIMEOUT, first, || {}, |_| {}).await
}

/// Like [`handshake`], calling `on_connected` once the dial succeeded and the
/// auth exchange begins (lets the UI tell "searching" from "authenticating").
/// `log` receives one short line per step, for the diagnostics list.
/// `dial_timeout` bounds the dial alone (see `FIRST_DIAL_TIMEOUT`).
/// `relays`: the desktop's own ones, which want the token they come with.
pub async fn handshake_with(
    endpoint: &Endpoint,
    node: &str,
    relays: &[RelaySpec],
    dial_timeout: Duration,
    first: ClientMsg,
    on_connected: impl FnOnce(),
    log: impl Fn(String),
) -> Result<Session, LinkError> {
    let ticket = EndpointTicket::from_str(node).map_err(|e| LinkError::Fatal(format!("bad desktop address: {e}")))?;
    let mut addr = ticket.endpoint_addr().clone();
    for spec in relays {
        relay::learn(endpoint, spec).await;
        if let Some(url) = relay::url_of(spec) {
            addr = addr.with_relay_url(url);
        }
    }
    // The ticket's addresses are only hints: iroh looks the node id up as well
    // (address lookup runs alongside whatever the address already carries), so
    // a relay or IP that has gone stale doesn't strand the dial.
    log(format!(
        "dial {} ({} direct, {} relay in the stored address)",
        addr.id.fmt_short(),
        addr.ip_addrs().count(),
        addr.relay_urls().count()
    ));
    let started = Instant::now();
    let conn = match tokio::time::timeout(dial_timeout, endpoint.connect(addr.clone(), ALPN)).await {
        Err(_) => {
            log(format!("dial timed out after {} s", dial_timeout.as_secs()));
            return Err(LinkError::Transient("the desktop did not answer".into()));
        }
        Ok(Err(e)) => {
            log(format!("dial failed after {} ms: {e}", started.elapsed().as_millis()));
            return Err(LinkError::Transient(format!("cannot reach the desktop: {e}")));
        }
        Ok(Ok(conn)) => conn,
    };
    let guard = ConnectionGuard(conn.clone());
    log(format!("dial ok in {} ms", started.elapsed().as_millis()));
    on_connected();
    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| {
        log(format!("open stream failed: {e}"));
        LinkError::Transient(format!("cannot open the stream: {e}"))
    })?;
    let timeout = if matches!(first, ClientMsg::Pair { .. }) { PAIR_HANDSHAKE_TIMEOUT } else { HANDSHAKE_TIMEOUT };
    // The server only learns about the stream when the first bytes arrive.
    let handshake_started = Instant::now();
    write_frame(&mut send, &first).await.map_err(|e| {
        log(format!("sending the first frame failed: {e}"));
        frame_err(e)
    })?;

    let mut token = None;
    let mut device_name = String::new();
    let mut info = (None, None, Vec::new(), None);
    let host_name = tokio::time::timeout(timeout, async {
        loop {
            let msg = match read_frame::<_, ServerMsg>(&mut recv).await {
                Ok(msg) => msg,
                // A frame we do not know (a newer desktop): skipped, as in `serve`.
                Err(FrameError::Json(e)) => {
                    log(format!("unknown frame skipped during the handshake: {e}"));
                    continue;
                }
                Err(e) => return Err(frame_err(e)),
            };
            match msg {
                ServerMsg::Paired { token: t, device_name: d } => {
                    token = Some(t);
                    device_name = d;
                }
                ServerMsg::Ready { device_name: d, host_name, app_version, proto, caps, user } => {
                    info = (app_version, proto, caps, user);
                    if device_name.is_empty() {
                        device_name = d;
                    }
                    return Ok(host_name);
                }
                ServerMsg::Error { message, fatal: true, .. } => return Err(LinkError::Fatal(message)),
                ServerMsg::Error { message, .. } => return Err(LinkError::Transient(message)),
                // Nothing else is legal before `ready`; skip rather than fail.
                _ => {}
            }
        }
    })
    .await;
    let host_name = match host_name {
        Err(_) => {
            log(format!("handshake timed out after {} s", timeout.as_secs()));
            return Err(LinkError::Transient("the desktop did not finish the handshake".into()));
        }
        Ok(Err(e)) => {
            log(format!("handshake failed after {} ms: {}", handshake_started.elapsed().as_millis(), e.message()));
            return Err(e);
        }
        Ok(Ok(host)) => host,
    };
    log(format!("handshake ok in {} ms", handshake_started.elapsed().as_millis()));
    let (app_version, proto, caps, user) = info;
    Ok(Session { _guard: guard, endpoint: endpoint.clone(), conn, send, recv, host_name, device_name, app_version, proto, caps, user, token })
}

fn frame_err(e: FrameError) -> LinkError {
    LinkError::Transient(match e {
        FrameError::Closed => "the desktop closed the connection".to_string(),
        other => other.to_string(),
    })
}

/// Host name and desktop fingerprint of a pairing link, without connecting.
pub fn inspect_ticket(ticket: &str) -> Result<(String, String), String> {
    let parsed = flowcode_remote_proto::PairingTicket::parse(ticket).map_err(|e| e.to_string())?;
    let node = EndpointTicket::from_str(&parsed.node).map_err(|e| format!("bad desktop address: {e}"))?;
    Ok((parsed.host, flowcode_remote_proto::node_fingerprint(&node.endpoint_addr().id.to_string())))
}

/// A stable id for the desktop a stored ticket points at (its node id); the
/// ticket string itself changes with the desktop's addresses.
pub fn computer_id(node_ticket: &str) -> String {
    EndpointTicket::from_str(node_ticket).map_or_else(|_| node_ticket.to_string(), |t| t.endpoint_addr().id.to_string())
}

/// The relays `paths` reach the peer through, the selected path's first.
pub fn open_relays(paths: &iroh::endpoint::PathList<'_>) -> Vec<RelayUrl> {
    let mut out: Vec<RelayUrl> = Vec::new();
    for selected in [true, false] {
        for path in paths.iter().filter(|p| p.is_selected() == selected) {
            if let TransportAddr::Relay(url) = path.remote_addr() {
                if !out.contains(url) {
                    out.push(url.clone());
                }
            }
        }
    }
    out
}

/// The IP addresses `paths` reach the peer at.
pub fn open_addrs(paths: &iroh::endpoint::PathList<'_>) -> Vec<SocketAddr> {
    let mut out: Vec<SocketAddr> = Vec::new();
    for path in paths.iter() {
        if let TransportAddr::Ip(addr) = path.remote_addr() {
            let addr = SocketAddr::new(addr.ip().to_canonical(), addr.port());
            if !out.contains(&addr) {
                out.push(addr);
            }
        }
    }
    out
}

/// `node_ticket` with its relay replaced by the one the desktop was just reached
/// through (`open`, see `open_relays`) and the local addresses it answered at
/// (`direct`) added; None when that changes nothing. A stored relay the desktop
/// has left costs each dial about a second, and an address on the local network
/// makes the next dial there independent of any server.
pub fn refreshed_ticket(node_ticket: &str, open: &[RelayUrl], direct: &[SocketAddr]) -> Option<String> {
    let ticket = EndpointTicket::from_str(node_ticket).ok()?;
    let addr = ticket.endpoint_addr();
    let stored: Vec<&RelayUrl> = addr.relay_urls().collect();
    let relays: Vec<RelayUrl> = match open.first() {
        Some(current) if !matches!(stored[..], [only] if open.contains(only)) => vec![current.clone()],
        _ => stored.into_iter().cloned().collect(),
    };
    let ips: Vec<SocketAddr> = addr.ip_addrs().copied().collect();
    let addrs = relays.into_iter().map(TransportAddr::Relay).chain(lan::merge_addrs(&ips, direct).into_iter().map(TransportAddr::Ip));
    let fresh = EndpointAddr::from_parts(addr.id, addrs);
    (fresh != *addr).then(|| EndpointTicket::new(fresh).to_string())
}

/// The path `session`'s link is on now, given the desktop's own relay and the coming one.
pub fn route_now(conn: &Connection, endpoint: &Endpoint, own: &OwnRelays) -> Option<Route> {
    route::route_of(&conn.paths(), own.current.as_ref(), own.next.as_ref(), !route::relay_reachable(endpoint))
}

/// The desktop's self-hosted relays, as `hostrelay` tells them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OwnRelays {
    pub current: Option<RelaySpec>,
    pub next: Option<RelaySpec>,
}

impl OwnRelays {
    /// What to answer once they are stored; none when the desktop uses the public relays.
    pub fn ack(&self) -> Option<ClientMsg> {
        let spec = self.next.as_ref().or(self.current.as_ref())?;
        Some(ClientMsg::RelayAck { fingerprint: spec.fingerprint() })
    }

    /// Makes `endpoint` able to use them.
    pub async fn learn(&self, endpoint: &Endpoint) {
        for spec in self.current.iter().chain(&self.next) {
            relay::learn(endpoint, spec).await;
        }
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;

    #[test]
    fn the_stored_relay_follows_the_desktop() {
        let id = SecretKey::generate().public();
        let (eu, us) = (RelayUrl::from_str("https://eu.example./").unwrap(), RelayUrl::from_str("https://us.example./").unwrap());
        let ip = "192.168.1.5:4433".parse().unwrap();
        let stored = EndpointTicket::new(EndpointAddr::new(id).with_ip_addr(ip).with_relay_url(eu.clone())).to_string();
        // Unknown, unchanged, or still open beside another one: nothing to write.
        assert_eq!(refreshed_ticket(&stored, &[], &[]), None);
        assert_eq!(refreshed_ticket(&stored, std::slice::from_ref(&eu), &[ip]), None);
        assert_eq!(refreshed_ticket(&stored, &[us.clone(), eu], &[]), None);
        assert_eq!(refreshed_ticket("not a ticket", std::slice::from_ref(&us), &[]), None);

        let fresh = refreshed_ticket(&stored, std::slice::from_ref(&us), &[]).unwrap();
        assert_eq!(computer_id(&fresh), computer_id(&stored));
        let ticket = EndpointTicket::from_str(&fresh).unwrap();
        assert_eq!(ticket.endpoint_addr().relay_urls().collect::<Vec<_>>(), [&us]);
        assert_eq!(ticket.endpoint_addr().ip_addrs().collect::<Vec<_>>(), [&ip]);
        assert_eq!(refreshed_ticket(&fresh, std::slice::from_ref(&us), &[]), None);
        // The computer moved to another port, on a link with no relay at all.
        let moved = "192.168.1.5:5000".parse().unwrap();
        let fresh = EndpointTicket::from_str(&refreshed_ticket(&fresh, &[], &[moved]).unwrap()).unwrap();
        assert_eq!(fresh.endpoint_addr().ip_addrs().collect::<Vec<_>>(), [&moved]);
        assert_eq!(fresh.endpoint_addr().relay_urls().collect::<Vec<_>>(), [&us]);
    }

    #[test]
    fn the_coming_relay_is_the_one_acknowledged() {
        let spec = |url: &str| RelaySpec { url: url.into(), token: None, udp: true };
        let (a, b) = (spec("https://a.example"), spec("https://b.example"));
        assert!(OwnRelays::default().ack().is_none());
        let ack = |own: OwnRelays| match own.ack() {
            Some(ClientMsg::RelayAck { fingerprint }) => fingerprint,
            _ => panic!(),
        };
        assert_eq!(ack(OwnRelays { current: Some(a.clone()), next: None }), a.fingerprint());
        assert_eq!(ack(OwnRelays { current: Some(a), next: Some(b.clone()) }), b.fingerprint());
    }

    #[test]
    fn a_fresh_endpoint_gets_more_time_than_a_reused_one() {
        assert_eq!(dial_timeout(0, true), FIRST_DIAL_TIMEOUT);
        assert_eq!(dial_timeout(0, false), FRESH_DIAL_TIMEOUT);
        assert_eq!(dial_timeout(1, false), DIAL_TIMEOUT);
    }

    async fn local_endpoint() -> Endpoint {
        Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind_addr("127.0.0.1:0").unwrap()
            .bind().await.unwrap()
    }

    #[tokio::test]
    async fn abandoned_authentication_closes_transport_without_waiting_for_idle_timeout() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let server = local_endpoint().await;
            let client = local_endpoint().await;
            let ticket = EndpointTicket::new(server.addr()).to_string();
            let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
            let host = async {
                let connection = server.accept().await.unwrap().await.unwrap();
                let (_send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(read_frame::<_, ClientMsg>(&mut recv).await.unwrap(), ClientMsg::Auth { .. }));
                seen_tx.send(()).unwrap();
                // No Ready: recovery must cancel the blocked handshake and close QUIC.
                let reason = connection.closed().await;
                assert!(reason.to_string().contains("link dropped"), "{reason}");
            };
            let phone = async {
                tokio::select! {
                    result = handshake(&client, &ticket, ClientMsg::Auth { token: "test".into() }) => {
                        panic!("handshake completed unexpectedly: {:?}", result.err());
                    }
                    _ = seen_rx => {}
                }
            };
            tokio::join!(host, phone);
            tokio::join!(server.close(), client.close());
        }).await.expect("cancelled handshake kept the transport alive");
    }

    #[tokio::test]
    async fn successful_session_keeps_transport_until_session_is_dropped() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let server = local_endpoint().await;
            let client = local_endpoint().await;
            let ticket = EndpointTicket::new(server.addr()).to_string();
            let host = async {
                let connection = server.accept().await.unwrap().await.unwrap();
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                assert!(matches!(read_frame::<_, ClientMsg>(&mut recv).await.unwrap(), ClientMsg::Auth { .. }));
                write_frame(&mut send, &ServerMsg::Ready {
                    device_name: "phone".into(), host_name: "desktop".into(),
                    app_version: None, proto: None, caps: vec![], user: None,
                }).await.unwrap();
                connection.closed().await;
            };
            let phone = async {
                let session = handshake(&client, &ticket, ClientMsg::Auth { token: "test".into() }).await.unwrap();
                let observer = session.conn.clone();
                assert!(observer.close_reason().is_none());
                drop(session);
                // Even an extra handle must not keep an abandoned session alive.
                assert!(observer.close_reason().is_some());
            };
            tokio::join!(host, phone);
            tokio::join!(server.close(), client.close());
        }).await.expect("dropped session kept the transport alive");
    }
}
