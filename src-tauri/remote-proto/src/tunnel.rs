//! The transport-agnostic half of a loopback tunnel: a TCP listener whose
//! connections are each carried over one stream of a host's link (desktop
//! client `remote_client/tunnel.rs`, phone `tunnel.rs`). The streams themselves
//! (iroh) stay with the callers.

use std::io::ErrorKind;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

/// Bytes each direction of a tunnelled connection buffers (tokio's default is 8 KiB: many small writes for a big bundle).
pub const COPY_BUF: usize = 64 * 1024;
/// How long a port is tried to see whether something already answers on it.
const IN_USE_TIMEOUT: Duration = Duration::from_millis(300);
/// Pause after a failed accept, so a persistent failure does not spin.
const ACCEPT_RETRY: Duration = Duration::from_millis(100);

/// A loopback port held on both `127.0.0.1` and `::1`: `localhost` means either one, and a server of this machine on
/// the other family would otherwise answer in the tunnel's place.
pub struct LoopbackListener {
    v4: TcpListener,
    /// `None` only where IPv6 is not available.
    v6: Option<TcpListener>,
}

impl LoopbackListener {
    async fn bind(port: u16) -> std::io::Result<Self> {
        let v4 = TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await?;
        let port = v4.local_addr()?.port();
        let v6 = match TcpListener::bind(SocketAddr::from((Ipv6Addr::LOCALHOST, port))).await {
            Ok(v6) => Some(v6),
            Err(e) if matches!(e.kind(), ErrorKind::AddrInUse | ErrorKind::PermissionDenied) => return Err(e),
            Err(_) => None,
        };
        Ok(Self { v4, v6 })
    }

    pub fn port(&self) -> std::io::Result<u16> {
        Ok(self.v4.local_addr()?.port())
    }

    async fn accept(&self) -> std::io::Result<TcpStream> {
        let (tcp, _) = match &self.v6 {
            Some(v6) => tokio::select! {
                a = self.v4.accept() => a?,
                a = v6.accept() => a?,
            },
            None => self.v4.accept().await?,
        };
        Ok(tcp)
    }
}

/// Whether something of this machine already answers on `port`. A bind alone does not tell: Windows lets `127.0.0.1:N`
/// be bound over a server listening on `0.0.0.0:N`, whose connections the tunnel would then take.
async fn in_use(port: u16) -> bool {
    let answers = |ip: IpAddr| async move { matches!(tokio::time::timeout(IN_USE_TIMEOUT, TcpStream::connect(SocketAddr::from((ip, port)))).await, Ok(Ok(_))) };
    let (v4, v6) = tokio::join!(answers(Ipv4Addr::LOCALHOST.into()), answers(Ipv6Addr::LOCALHOST.into()));
    v4 || v6
}

/// Binds the first of `candidates` that is free, else any free loopback port.
pub async fn bind_first(candidates: &[u16]) -> std::io::Result<LoopbackListener> {
    for &port in candidates {
        if !in_use(port).await {
            if let Ok(listener) = LoopbackListener::bind(port).await {
                return Ok(listener);
            }
        }
    }
    // The system picks a port free on IPv4; on a clash with IPv6 it picks again.
    let mut last = None;
    for _ in 0..8 {
        match LoopbackListener::bind(0).await {
            Ok(listener) => return Ok(listener),
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| ErrorKind::AddrInUse.into()))
}

/// Accepts connections and runs `on_conn` for each, until `idle` passes with no connection open and none arriving. Streams in flight die with it.
pub async fn serve_until_idle<F, Fut>(listener: LoopbackListener, idle: Duration, touch: Arc<Notify>, mut on_conn: F)
where
    F: FnMut(TcpStream) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let mut streams = tokio::task::JoinSet::new();
    'serve: loop {
        let accepted = if streams.is_empty() {
            let sleep = tokio::time::sleep(idle);
            tokio::pin!(sleep);
            loop {
                tokio::select! {
                    accepted = listener.accept() => break accepted,
                    _ = &mut sleep => break 'serve,
                    // Asked for again: the clock starts over.
                    _ = touch.notified() => sleep.as_mut().reset(tokio::time::Instant::now() + idle),
                }
            }
        } else {
            // Something is open: not idle. When it ends the clock starts over.
            tokio::select! {
                accepted = listener.accept() => accepted,
                _ = streams.join_next() => continue,
            }
        };
        // A client that gave up before being accepted, or no free descriptor right now: neither ends the tunnel.
        let Ok(tcp) = accepted else {
            tokio::time::sleep(ACCEPT_RETRY).await;
            continue;
        };
        // Requests and WebSocket messages are small writes: Nagle would hold them back.
        let _ = tcp.set_nodelay(true);
        streams.spawn(on_conn(tcp));
    }
}

/// Sends `header` (the stream's first line) and copies bytes both ways between `tcp` and the stream halves. Returns `send` and whether both directions ended cleanly: the caller then finishes the stream, or else resets it. After a failure (the other PC refused the port, the link died) `tcp` is reset too, so a browser sees a failed connection and not a short but complete answer.
pub async fn pipe<R, W>(mut tcp: TcpStream, header: &str, recv: R, mut send: W) -> (W, bool)
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    if send.write_all(header.as_bytes()).await.is_err() {
        refuse(tcp);
        return (send, false);
    }
    let mut stream = tokio::io::join(recv, send);
    let clean = tokio::io::copy_bidirectional_with_sizes(&mut stream, &mut tcp, COPY_BUF, COPY_BUF).await.is_ok();
    if !clean {
        refuse(tcp);
    }
    (stream.into_inner().1, clean)
}

/// Closes `tcp` with a reset instead of a normal end.
pub fn refuse(tcp: TcpStream) {
    let _ = tcp.set_zero_linger();
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn pipe_sends_the_header_then_copies_both_ways() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // The "host" end of the stream: an in-memory duplex.
        let (near, mut far) = tokio::io::duplex(1024);
        let (recv, send) = tokio::io::split(near);
        let serve = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            pipe(tcp, "port 5173\n", recv, send).await.1
        });
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(b"GET /").await.unwrap();
        let mut got = vec![0u8; 15];
        far.read_exact(&mut got).await.unwrap();
        assert_eq!(&got, b"port 5173\nGET /");
        far.write_all(b"200 OK").await.unwrap();
        let mut back = [0u8; 6];
        client.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"200 OK");
        // Both ends closed: the copy ends.
        drop(client);
        drop(far);
        tokio::time::timeout(Duration::from_secs(5), serve).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_failed_stream_resets_the_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let recv = tokio_test_error::FailingReader;
        let serve = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            pipe(tcp, "port 1\n", recv, tokio::io::sink()).await.1
        });
        let mut client = TcpStream::connect(addr).await.unwrap();
        assert!(!serve.await.unwrap());
        assert_eq!(client.read_u8().await.unwrap_err().kind(), ErrorKind::ConnectionReset);
    }

    mod tokio_test_error {
        use std::pin::Pin;
        use std::task::{Context, Poll};
        /// The read half of a stream the other PC reset.
        pub struct FailingReader;
        impl tokio::io::AsyncRead for FailingReader {
            fn poll_read(self: Pin<&mut Self>, _: &mut Context<'_>, _: &mut tokio::io::ReadBuf<'_>) -> Poll<std::io::Result<()>> {
                Poll::Ready(Err(std::io::ErrorKind::ConnectionReset.into()))
            }
        }
    }

    #[tokio::test]
    async fn a_closed_tunnel_port_is_reused_when_free_and_replaced_when_taken() {
        let first = bind_first(&[]).await.unwrap();
        let port = first.port().unwrap();
        drop(first);
        let again = bind_first(&[port]).await.unwrap();
        assert_eq!(again.port().unwrap(), port);
        let other = bind_first(&[port]).await.unwrap();
        assert_ne!(other.port().unwrap(), port);
    }

    #[tokio::test]
    async fn a_port_served_on_any_address_is_left_alone() {
        for ip in ["127.0.0.1:0", "0.0.0.0:0", "[::1]:0"] {
            let Ok(server) = TcpListener::bind(ip).await else { continue };
            let port = server.local_addr().unwrap().port();
            assert_ne!(bind_first(&[port]).await.unwrap().port().unwrap(), port, "{ip}");
        }
    }

    #[tokio::test]
    async fn both_loopback_families_reach_the_tunnel() {
        let listener = bind_first(&[]).await.unwrap();
        let port = listener.port().unwrap();
        let has_v6 = listener.v6.is_some();
        let serve = tokio::spawn(serve_until_idle(listener, Duration::from_secs(5), Arc::new(Notify::new()), |mut tcp| async move {
            let _ = tcp.write_all(b"x").await;
        }));
        assert_eq!(TcpStream::connect(("127.0.0.1", port)).await.unwrap().read_u8().await.unwrap(), b'x');
        if has_v6 {
            assert_eq!(TcpStream::connect(("::1", port)).await.unwrap().read_u8().await.unwrap(), b'x');
        }
        serve.abort();
    }

    #[tokio::test]
    async fn the_first_free_candidate_wins() {
        let a = bind_first(&[]).await.unwrap();
        let b = bind_first(&[]).await.unwrap();
        let (pa, pb) = (a.port().unwrap(), b.port().unwrap());
        // `a` is taken: `b`'s port is the first free one.
        let got = bind_first(&[pa, pb]).await.unwrap();
        assert_ne!(got.port().unwrap(), pa);
        drop(b);
        let got = bind_first(&[pa, pb]).await.unwrap();
        assert_eq!(got.port().unwrap(), pb);
    }

    #[tokio::test]
    async fn an_unused_listener_ends_after_the_idle_time() {
        let listener = bind_first(&[]).await.unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), serve_until_idle(listener, Duration::from_millis(80), Arc::new(Notify::new()), |_tcp| async {})).await;
        assert!(ended.is_ok());
    }

    #[tokio::test]
    async fn touching_a_listener_restarts_its_idle_clock() {
        let listener = bind_first(&[]).await.unwrap();
        let touch = Arc::new(Notify::new());
        let serve = tokio::spawn(serve_until_idle(listener, Duration::from_millis(200), Arc::clone(&touch), |_tcp| async {}));
        for _ in 0..3 {
            tokio::time::sleep(Duration::from_millis(120)).await;
            touch.notify_one();
        }
        assert!(!serve.is_finished());
        assert!(tokio::time::timeout(Duration::from_secs(5), serve).await.is_ok());
    }

    #[tokio::test]
    async fn an_open_connection_keeps_the_listener_and_the_clock_restarts_after_it() {
        let listener = bind_first(&[]).await.unwrap();
        let port = listener.port().unwrap();
        let serve = tokio::spawn(serve_until_idle(listener, Duration::from_millis(100), Arc::new(Notify::new()), |_tcp| async {
            tokio::time::sleep(Duration::from_millis(400)).await;
        }));
        let _client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(!serve.is_finished());
        assert!(tokio::time::timeout(Duration::from_secs(5), serve).await.is_ok());
    }
}
