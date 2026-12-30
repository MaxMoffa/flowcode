//! Finding a paired computer on the local network without any server. The host
//! announces itself over mDNS while remote access is on; a client only asks
//! while it is dialing. An address is just a hint: the peer still has to prove
//! its key, and the device its token.

use crate::route::{net_of, Net};
use futures_lite::stream::Boxed;
use iroh::address_lookup::{AddrFilter, AddressLookup, EndpointData, Error, Item};
use iroh::endpoint::Builder;
use iroh::{Endpoint, EndpointId, TransportAddr};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use std::borrow::Cow;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Not iroh's shared name, so only Flowcode computers answer each other.
const SERVICE: &str = "flowcode";
/// A host only answers; its own periodic query is noise, so it is rare.
const HOST_CADENCE: Duration = Duration::from_secs(10);
/// Direct addresses kept in a stored ticket.
const MAX_ADDRS: usize = 8;

fn local_only() -> AddrFilter {
    AddrFilter::new(|addrs| Cow::Owned(addrs.iter().filter(|a| matches!(a, TransportAddr::Ip(ip) if net_of(ip.ip()) == Net::Lan)).cloned().collect()))
}

#[derive(Debug, Default)]
struct Announcer {
    mdns: Option<MdnsAddressLookup>,
    last: Option<EndpointData>,
}

/// The host's announcement, which can be turned on and off while the endpoint runs.
#[derive(Debug, Clone, Default)]
pub struct Announce(Arc<Mutex<Announcer>>);

impl Announce {
    /// Starts or stops announcing `id`. Inside a tokio runtime.
    pub fn set(&self, id: EndpointId, on: bool) -> Result<(), String> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !on {
            state.mdns = None;
            return Ok(());
        }
        if state.mdns.is_none() {
            let mdns = MdnsAddressLookup::builder()
                .service_name(SERVICE)
                .discovery_cadence(HOST_CADENCE)
                .addr_filter(local_only())
                .build(id)
                .map_err(|e| e.to_string())?;
            if let Some(data) = &state.last {
                mdns.publish(data);
            }
            state.mdns = Some(mdns);
        }
        Ok(())
    }
}

impl AddressLookup for Announce {
    fn publish(&self, data: &EndpointData) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mdns) = &state.mdns {
            mdns.publish(data);
        }
        state.last = Some(data.clone());
    }
}

/// The client's side: asks the network for a computer only while a dial wants it.
#[derive(Debug, Clone)]
pub struct Find(EndpointId);

impl Find {
    /// Makes `endpoint` look for the computers it dials on the local network too.
    pub fn install(endpoint: &Endpoint) {
        if let Ok(services) = endpoint.address_lookup() {
            services.add(Find(endpoint.id()));
        }
    }
}

/// Keeps the mDNS service alive exactly as long as its results are wanted.
struct Search {
    _mdns: MdnsAddressLookup,
    found: Boxed<Result<Item, Error>>,
}

impl futures_lite::Stream for Search {
    type Item = Result<Item, Error>;
    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<Self::Item>> {
        self.found.as_mut().poll_next(cx)
    }
}

impl AddressLookup for Find {
    fn resolve(&self, id: EndpointId) -> Option<Boxed<Result<Item, Error>>> {
        let mdns = MdnsAddressLookup::builder().service_name(SERVICE).advertise(false).build(self.0).ok()?;
        let found = mdns.resolve(id)?;
        Some(Box::pin(Search { _mdns: mdns, found }))
    }
}

/// The UDP ports a host was last bound to, tried again at the next start so the addresses its devices remember stay
/// good. 0: none yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Ports {
    pub v4: u16,
    pub v6: u16,
}

/// Binds on `ports`, or on any free ones when they are taken. `builder` makes the same builder each time.
pub async fn bind_on(ports: Ports, builder: impl Fn() -> Builder) -> Result<(Endpoint, Ports), String> {
    if ports.v4 != 0 {
        let fixed = builder()
            .bind_addr(SocketAddr::from((Ipv4Addr::UNSPECIFIED, ports.v4)))
            .and_then(|b| if ports.v6 == 0 { Ok(b) } else { b.bind_addr(SocketAddr::from((Ipv6Addr::UNSPECIFIED, ports.v6))) });
        if let Ok(fixed) = fixed {
            if let Ok(endpoint) = fixed.bind().await {
                let bound = ports_of(&endpoint);
                return Ok((endpoint, bound));
            }
        }
    }
    let endpoint = builder().bind().await.map_err(|e| e.to_string())?;
    let bound = ports_of(&endpoint);
    Ok((endpoint, bound))
}

fn ports_of(endpoint: &Endpoint) -> Ports {
    let sockets = endpoint.bound_sockets();
    let port = |v4: bool| sockets.iter().find(|a| a.is_ipv4() == v4).map_or(0, |a| a.port());
    Ports { v4: port(true), v6: port(false) }
}

/// `stored` updated with the direct addresses a live link just used (`seen`): the same machine on another port
/// replaces its old entry, the oldest go past `MAX_ADDRS`. Internet addresses are left out, they change too often.
pub fn merge_addrs(stored: &[SocketAddr], seen: &[SocketAddr]) -> Vec<SocketAddr> {
    let mut out: Vec<SocketAddr> = Vec::new();
    for addr in seen.iter().filter(|a| net_of(a.ip()) != Net::Internet && !a.ip().is_loopback()) {
        if !out.contains(addr) {
            out.push(*addr);
        }
    }
    for addr in stored {
        if !out.iter().any(|a| a.ip() == addr.ip()) {
            out.push(*addr);
        }
    }
    out.truncate(MAX_ADDRS);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addrs(list: &[&str]) -> Vec<SocketAddr> {
        list.iter().map(|a| a.parse().unwrap()).collect()
    }

    #[test]
    fn a_new_port_replaces_the_old_one_and_public_addresses_are_not_learnt() {
        let stored = addrs(&["192.168.1.20:5000", "100.101.1.1:5000", "203.0.113.7:9"]);
        let seen = addrs(&["192.168.1.20:6000", "198.51.100.1:7"]);
        assert_eq!(merge_addrs(&stored, &seen), addrs(&["192.168.1.20:6000", "100.101.1.1:5000", "203.0.113.7:9"]));
    }

    #[test]
    fn the_list_stays_short() {
        let stored: Vec<_> = (0..20).map(|i| SocketAddr::from(([10, 0, 0, i], 1))).collect();
        assert_eq!(merge_addrs(&stored, &addrs(&["10.0.1.1:1"])).len(), MAX_ADDRS);
    }
}
