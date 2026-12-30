//! Which relays an endpoint uses: iroh's public ones, or the user's own with
//! the public ones as a backup.

use crate::route::{net_of, Net};
use flowcode_remote_proto::RelaySpec;
use iroh::dns::DnsResolver;
use iroh::{Endpoint, RelayConfig, RelayMode, RelayUrl, SecretKey, Watcher};
use iroh_relay::client::{ClientBuilder, ConnectError};
use iroh_relay::tls::{default_provider, CaTlsConfig};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long the own relay may stay unreachable before the public ones step in.
pub const BACKUP_AFTER: Duration = Duration::from_secs(20);
/// How often the own relay is tried again meanwhile.
const RETRY_OWN: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const UDP_TIMEOUT: Duration = Duration::from_secs(4);

/// The iroh configuration of `spec`; the error is one of `bad-url`, `insecure`.
pub fn config_of(spec: &RelaySpec) -> Result<(RelayUrl, Arc<RelayConfig>), &'static str> {
    let url: RelayUrl = spec.url.trim().parse().map_err(|_| "bad-url")?;
    let host = url.host_str().unwrap_or_default().to_string();
    match url.scheme() {
        "https" if !host.is_empty() => {}
        // Plain HTTP would show the token to the network: only where that is the user's own.
        "http" => {
            let private = host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok_and(|ip| net_of(ip) != Net::Internet);
            if !private && host != "localhost" {
                return Err("insecure");
            }
        }
        _ => return Err("bad-url"),
    }
    // Address discovery runs over TLS too.
    let quic = (spec.udp && url.scheme() == "https").then(Default::default);
    let mut config = RelayConfig::new(url.clone(), quic);
    if let Some(token) = spec.token.as_deref().filter(|t| !t.is_empty()) {
        config = config.with_auth_token(token);
    }
    Ok((url, Arc::new(config)))
}

/// The relay's address as iroh compares it; `None` for an unusable spec.
pub fn url_of(spec: &RelaySpec) -> Option<RelayUrl> {
    config_of(spec).ok().map(|(url, _)| url)
}

/// What an endpoint starts with: the public relays, or only the user's own.
pub fn start_mode(own: Option<&RelaySpec>) -> RelayMode {
    match own.and_then(|spec| config_of(spec).ok()) {
        Some((_, config)) => RelayMode::Custom(config.into_map()),
        None => RelayMode::Default,
    }
}

trait IntoMap {
    fn into_map(self) -> iroh::RelayMap;
}

impl IntoMap for Arc<RelayConfig> {
    fn into_map(self) -> iroh::RelayMap {
        iroh::RelayMap::from_iter([self])
    }
}

async fn add_public(endpoint: &Endpoint) {
    for config in RelayMode::Default.relay_map().relays::<Vec<_>>() {
        endpoint.insert_relay(config.url.clone(), config).await;
    }
}

async fn remove_public(endpoint: &Endpoint) {
    for url in RelayMode::Default.relay_map().urls::<Vec<_>>() {
        endpoint.remove_relay(&url).await;
    }
}

/// Lets a client reach a host through the host's own relay (whose token it needs before it dials).
pub async fn learn(endpoint: &Endpoint, spec: &RelaySpec) {
    if let Ok((url, config)) = config_of(spec) {
        endpoint.insert_relay(url, config).await;
    }
}

/// Moves a running host from the relay `from` (`None`: the public ones) to `to`.
pub async fn switch(endpoint: &Endpoint, from: Option<&RelaySpec>, to: Option<&RelaySpec>) {
    // The new ones first: the endpoint is never without a relay.
    let added = match to {
        Some(spec) => {
            learn(endpoint, spec).await;
            url_of(spec)
        }
        None => {
            add_public(endpoint).await;
            None
        }
    };
    if to.is_some() {
        remove_public(endpoint).await;
    }
    if let Some(old) = from.and_then(url_of).filter(|old| Some(old) != added.as_ref()) {
        endpoint.remove_relay(&old).await;
    }
}

/// Result of trying a relay the way a device would.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Probe {
    pub ms: u32,
    /// Its address discovery answered on UDP.
    pub udp: bool,
}

/// Connects to `spec` as an unknown device. Errors: `bad-url`, `insecure`, `denied` (wrong token), `unreachable`.
pub async fn probe(spec: &RelaySpec) -> Result<Probe, &'static str> {
    let (url, _) = config_of(spec)?;
    let tls = CaTlsConfig::default().client_config(default_provider()).map_err(|_| "unreachable")?;
    let mut builder = ClientBuilder::new(url.clone(), SecretKey::generate(), DnsResolver::new()).tls_client_config(tls.clone());
    if let Some(token) = spec.token.as_deref().filter(|t| !t.is_empty()) {
        builder = builder.auth_token(token);
    }
    let connect = async {
        let started = Instant::now();
        match tokio::time::timeout(PROBE_TIMEOUT, builder.connect()).await {
            Ok(Ok(_client)) => Ok(u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX)),
            Ok(Err(ConnectError::Handshake { .. } | ConnectError::InvalidAuthToken { .. })) => Err("denied"),
            _ => Err("unreachable"),
        }
    };
    let udp = async { spec.udp && url.scheme() == "https" && udp_answers(&url, tls).await };
    let (ms, udp) = tokio::join!(connect, udp);
    Ok(Probe { ms: ms?, udp })
}

/// Whether the relay's address discovery (QUIC on UDP 7842) can be reached.
async fn udp_answers(url: &RelayUrl, tls: rustls::ClientConfig) -> bool {
    let Some(host) = url.host_str().map(|h| h.trim_end_matches('.').to_string()) else { return false };
    let check = async {
        let port = iroh_relay::defaults::DEFAULT_RELAY_QUIC_PORT;
        let addrs: Vec<_> = tokio::net::lookup_host((host.trim_matches(['[', ']']), port)).await.ok()?.collect();
        for addr in addrs {
            let bind = if addr.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" };
            let Ok(endpoint) = noq::Endpoint::client(bind.parse().ok()?) else { continue };
            let client = iroh_relay::quic::QuicClient::new(endpoint, tls.clone());
            if let Ok(connection) = client.create_conn(addr, &host).await {
                connection.close(0u32.into(), b"");
                return Some(());
            }
        }
        None
    };
    matches!(tokio::time::timeout(UDP_TIMEOUT, check).await, Ok(Some(())))
}

/// Whether the endpoint is connected to the relay at `url`.
fn home_is(endpoint: &Endpoint, url: &RelayUrl) -> bool {
    endpoint.home_relay_status().get().iter().any(|r| r.is_connected() && r.url() == url)
}

/// Keeps a host on its own relay `spec`: brings in the public ones when it stays unreachable for `after`, drops them
/// once it answers again. `on_backup` hears every change. Runs until the endpoint closes or the task is aborted.
pub async fn keep_backup(endpoint: Endpoint, spec: RelaySpec, after: Duration, on_backup: impl Fn(bool)) {
    let Some(url) = url_of(&spec) else { return };
    let look = (after / 4).clamp(Duration::from_millis(100), Duration::from_secs(5));
    let mut last_seen = Instant::now();
    while !endpoint.is_closed() {
        tokio::time::sleep(look).await;
        if home_is(&endpoint, &url) {
            last_seen = Instant::now();
            continue;
        }
        if last_seen.elapsed() < after {
            continue;
        }
        add_public(&endpoint).await;
        on_backup(true);
        while probe(&spec).await.is_err() {
            if endpoint.is_closed() {
                return;
            }
            tokio::time::sleep(RETRY_OWN.min(after * 2)).await;
        }
        remove_public(&endpoint).await;
        on_backup(false);
        last_seen = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(url: &str) -> RelaySpec {
        RelaySpec { url: url.into(), token: Some("t".into()), udp: true }
    }

    #[test]
    fn only_private_addresses_may_go_without_tls() {
        assert!(config_of(&spec("https://relay.example.org")).is_ok());
        assert!(config_of(&spec("http://192.168.1.4:3340")).is_ok());
        assert!(config_of(&spec("http://100.101.1.1:3340")).is_ok());
        assert_eq!(config_of(&spec("http://relay.example.org")).unwrap_err(), "insecure");
        assert_eq!(config_of(&spec("http://203.0.113.7")).unwrap_err(), "insecure");
        assert_eq!(config_of(&spec("ftp://relay.example.org")).unwrap_err(), "bad-url");
        assert_eq!(config_of(&spec("nonsense")).unwrap_err(), "bad-url");
    }

    #[test]
    fn the_token_and_discovery_reach_the_config() {
        let (_, config) = config_of(&spec("https://relay.example.org")).unwrap();
        assert_eq!(config.auth_token.as_deref(), Some("t"));
        assert!(config.quic.is_some());
        let (_, plain) = config_of(&spec("http://127.0.0.1:3340")).unwrap();
        assert!(plain.quic.is_none());
    }
}
