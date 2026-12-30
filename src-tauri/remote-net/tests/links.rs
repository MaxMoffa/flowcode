//! Real endpoints and a real relay server on this machine.

use flowcode_remote_net::lan::{bind_on, Announce, Find, Ports};
use flowcode_remote_net::route::route_of;
use flowcode_remote_net::{relay, Net, RelayRole, RouteKind};
use flowcode_remote_proto::RelaySpec;
use iroh::endpoint::{presets, Connection};
use iroh::{Endpoint, EndpointAddr, RelayMode, SecretKey};
use iroh_relay::server::{Access, AccessControl, ClientRequest, RelayConfig, Server, ServerConfig};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const ALPN: &[u8] = b"test/1";
const TOKEN: &str = "right";

#[derive(Debug)]
struct Token;

impl AccessControl for Token {
    async fn on_connect(&self, request: &ClientRequest) -> Access {
        if request.auth_token().as_deref() == Some(TOKEN) {
            Access::Allow
        } else {
            Access::Deny { reason: Some("wrong token".into()) }
        }
    }
}

async fn relay_on(addr: SocketAddr) -> (Server, RelaySpec) {
    let mut relay = RelayConfig::new(addr);
    relay.access = Arc::new(Token);
    let mut config = ServerConfig::default();
    config.relay = Some(relay);
    let server = Server::spawn(config).await.unwrap();
    let url = format!("http://{}", server.http_addr().unwrap());
    (server, RelaySpec { url, token: Some(TOKEN.into()), udp: true })
}

async fn local_relay() -> (Server, RelaySpec) {
    relay_on(([127, 0, 0, 1], 0).into()).await
}

/// An endpoint that can only talk through relays.
async fn relay_only(mode: RelayMode) -> Endpoint {
    Endpoint::builder(presets::Minimal).clear_ip_transports().relay_mode(mode).alpns(vec![ALPN.to_vec()]).bind().await.unwrap()
}

fn accept_all(endpoint: &Endpoint) {
    let endpoint = endpoint.clone();
    tokio::spawn(async move {
        while let Some(incoming) = endpoint.accept().await {
            tokio::spawn(async move {
                let Ok(connection) = incoming.await else { return };
                while let Ok((mut send, mut recv)) = connection.accept_bi().await {
                    if let Ok(data) = recv.read_to_end(64).await {
                        let _ = send.write_all(&data).await;
                        let _ = send.finish();
                    }
                }
            });
        }
    });
}

async fn echo(connection: &Connection) -> bool {
    let work = async {
        let (mut send, mut recv) = connection.open_bi().await.ok()?;
        send.write_all(b"hi").await.ok()?;
        send.finish().ok()?;
        recv.read_to_end(64).await.ok()
    };
    tokio::time::timeout(Duration::from_secs(5), work).await.ok().flatten().is_some_and(|d| d == b"hi")
}

async fn online(endpoint: &Endpoint) {
    tokio::time::timeout(Duration::from_secs(10), endpoint.online()).await.expect("no relay");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_knows_the_token_goes_through_the_own_relay() {
    let (_server, spec) = local_relay().await;
    let own = relay::url_of(&spec).unwrap();
    let host = relay_only(relay::start_mode(Some(&spec))).await;
    online(&host).await;
    accept_all(&host);
    let addr = EndpointAddr::new(host.id()).with_relay_url(own.clone());

    let client = relay_only(RelayMode::custom([])).await;
    relay::learn(&client, &spec).await;
    let connection = tokio::time::timeout(Duration::from_secs(10), client.connect(addr.clone(), ALPN)).await.unwrap().unwrap();
    assert!(echo(&connection).await);
    let route = route_of(&connection.paths(), Some(&spec), None, false).unwrap();
    assert_eq!((route.kind, route.relay), (RouteKind::Relay, Some(RelayRole::Own)));

    let stranger = relay_only(RelayMode::custom([])).await;
    relay::learn(&stranger, &RelaySpec { token: Some("wrong".into()), ..spec }).await;
    let refused = tokio::time::timeout(Duration::from_secs(3), stranger.connect(addr, ALPN)).await;
    assert!(!matches!(refused, Ok(Ok(_))));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_moves_between_relays_and_is_reachable_on_the_new_one() {
    let (_a, first) = local_relay().await;
    let (_b, second) = local_relay().await;
    let host = relay_only(relay::start_mode(Some(&first))).await;
    online(&host).await;
    accept_all(&host);
    relay::switch(&host, Some(&first), Some(&second)).await;
    let url = relay::url_of(&second).unwrap();
    let moved = async {
        while !host.addr().relay_urls().any(|u| *u == url) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), moved).await.expect("the host did not move");
    let client = relay_only(RelayMode::custom([])).await;
    relay::learn(&client, &second).await;
    let addr = EndpointAddr::new(host.id()).with_relay_url(url);
    let connection = tokio::time::timeout(Duration::from_secs(10), client.connect(addr, ALPN)).await.unwrap().unwrap();
    assert!(echo(&connection).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn probing_tells_a_wrong_token_from_a_dead_relay() {
    let (server, spec) = local_relay().await;
    assert!(relay::probe(&spec).await.is_ok());
    assert_eq!(relay::probe(&RelaySpec { token: Some("wrong".into()), ..spec.clone() }).await, Err("denied"));
    assert_eq!(relay::probe(&RelaySpec { token: None, ..spec.clone() }).await, Err("denied"));
    server.shutdown().await.unwrap();
    assert_eq!(relay::probe(&spec).await, Err("unreachable"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_public_relays_step_in_while_the_own_one_is_down() {
    let (server, spec) = local_relay().await;
    let addr = server.http_addr().unwrap();
    let host = relay_only(relay::start_mode(Some(&spec))).await;
    online(&host).await;
    let changes = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&changes);
    let task = tokio::spawn(relay::keep_backup(host.clone(), spec.clone(), Duration::from_millis(800), move |on| seen.lock().unwrap().push(on)));
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(changes.lock().unwrap().is_empty(), "a healthy relay needs no backup");
    server.shutdown().await.unwrap();
    let wait_for = |want: Vec<bool>| {
        let changes = Arc::clone(&changes);
        async move {
            let reached = async {
                while *changes.lock().unwrap() != want {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            };
            tokio::time::timeout(Duration::from_secs(25), reached).await.expect("no change");
        }
    };
    wait_for(vec![true]).await;
    let (_again, _) = relay_on(addr).await;
    wait_for(vec![true, false]).await;
    task.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_keeps_its_ports_across_restarts() {
    let builder = || Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled);
    let (first, ports) = bind_on(Ports::default(), builder).await.unwrap();
    assert_ne!(ports.v4, 0);
    // Taken: any free port will do.
    let (other, others) = bind_on(ports, builder).await.unwrap();
    assert_ne!(others.v4, ports.v4);
    first.close().await;
    drop(first);
    let (again, same) = bind_on(ports, builder).await.unwrap();
    assert_eq!(same.v4, ports.v4);
    again.close().await;
    other.close().await;
}

/// Needs multicast on a real network, which CI runners don't have: `cargo test -- --ignored`.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn a_computer_is_found_on_the_local_network_by_its_key_alone() {
    let announce = Announce::default();
    let host = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .secret_key(SecretKey::generate())
        .alpns(vec![ALPN.to_vec()])
        .address_lookup(announce.clone())
        .bind()
        .await
        .unwrap();
    accept_all(&host);
    announce.set(host.id(), true).unwrap();
    // Long after the first announcement: the client must get its answer by asking.
    tokio::time::sleep(Duration::from_secs(3)).await;
    for _ in 0..3 {
        let client = Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
        Find::install(&client);
        let started = std::time::Instant::now();
        let connection = tokio::time::timeout(Duration::from_secs(10), client.connect(EndpointAddr::new(host.id()), ALPN)).await.expect("not found").unwrap();
        println!("found and connected in {} ms", started.elapsed().as_millis());
        assert!(echo(&connection).await);
        let route = route_of(&connection.paths(), None, None, true).unwrap();
        assert_eq!((route.kind, route.net), (RouteKind::Direct, Some(Net::Lan)));
        client.close().await;
    }
    announce.set(host.id(), false).unwrap();
    let client = Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled).bind().await.unwrap();
    Find::install(&client);
    assert!(!matches!(tokio::time::timeout(Duration::from_secs(4), client.connect(EndpointAddr::new(host.id()), ALPN)).await, Ok(Ok(_))));
}
