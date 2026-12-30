//! What the desktop (as host and as client) and the phone share about reaching
//! each other over iroh: which relays an endpoint uses, how a computer is found
//! on the local network, and which path a connection ended up on.

pub mod lan;
pub mod relay;
pub mod route;

pub use route::{Net, RelayRole, Route, RouteKind};
