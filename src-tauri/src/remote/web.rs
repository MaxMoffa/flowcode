//! The browser's way in (headless host only): the web UI opens a WebSocket on the host's HTTP server and
//! speaks the same JSON `ClientMsg` / `ServerMsg` as the iroh link, one message per text frame (no length
//! prefix, no deflate). There is no pairing: the host decides who may reach its port (see
//! `headless/web.rs`), and each socket is a virtual device of its own, so tabs never replace each other.
//!
//! Also here: the HTTP forms of what iroh streams do (chat uploads, preview tunnels).

use std::pin::Pin;
use std::sync::atomic::AtomicU64;

use bytes::Bytes;
use flowcode_remote_proto::PreviewTarget;
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderValue, CACHE_CONTROL, CONNECTION, CONTENT_TYPE, HOST, TRANSFER_ENCODING, UPGRADE};
use hyper::{Request, Response, StatusCode, Version};
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::WebSocketStream;

use super::*;

/// Largest message the browser may send (a pasted `input` is split below this by the client).
pub const WS_MAX_MESSAGE: usize = 4 * 1024 * 1024;
/// A socket that sends nothing (not even the page's 20 s ping) for this long is dropped.
const READ_IDLE: Duration = Duration::from_secs(75);
/// A reply bigger than this is replaced by a note, like an oversized iroh frame.
const WS_MAX_SEND: usize = 16 * 1024 * 1024;
/// Time for a tunnelled server to answer with its response head.
const TUNNEL_HEAD_TIMEOUT: Duration = Duration::from_secs(60);

pub(super) type BoxSink = Pin<Box<dyn Sink<Message, Error = WsError> + Send>>;
pub(super) type BoxStream = Pin<Box<dyn Stream<Item = Result<Message, WsError>> + Send>>;
/// What the host's HTTP server answers with: small bodies and streamed (tunnel) ones alike.
pub type WebBody = UnsyncBoxBody<Bytes, Box<dyn std::error::Error + Send + Sync>>;

/// Counts the browser connections, for their virtual device ids.
static WEB_SEQ: AtomicU64 = AtomicU64::new(1);

// ---- the socket ------------------------------------------------------------------------------------------

/// One message as the text frame it travels in; too large a one becomes a note saying so.
fn encode_text(msg: &ServerMsg) -> Option<String> {
    let text = serde_json::to_string(msg).ok()?;
    if text.len() <= WS_MAX_SEND {
        return Some(text);
    }
    serde_json::to_string(&too_large_note(msg, text.len())).ok()
}

/// The single writer of a socket, like `transport::write_task`: interactive messages first, bulk ones
/// after, whatever is queued flushed together. Ends when the queue closes (after sending a Close frame)
/// or the socket breaks.
pub(super) async fn write_task<W>(mut sink: W, mut out_rx: mpsc::Receiver<ServerMsg>)
where
    W: Sink<Message, Error = WsError> + Unpin,
{
    let mut bulk = VecDeque::new();
    'send: while let Some(msg) = next_to_write(&mut out_rx, &mut bulk).await {
        let mut batched = 0usize;
        let mut next = Some(msg);
        while let Some(msg) = next.take() {
            if let Some(text) = encode_text(&msg) {
                batched += text.len();
                if sink.feed(Message::Text(text.into())).await.is_err() {
                    break 'send;
                }
            }
            // Interactive messages that queued up meanwhile ride along; bulk ones keep waiting their turn.
            while batched < WRITE_BATCH && bulk.len() < BULK_HELD && next.is_none() {
                match out_rx.try_recv() {
                    Ok(msg) if is_bulk(&msg) => bulk.push_back(msg),
                    Ok(msg) => next = Some(msg),
                    Err(_) => break,
                }
            }
        }
        if sink.flush().await.is_err() {
            break;
        }
    }
    let _ = tokio::time::timeout(Duration::from_secs(2), sink.close()).await;
}

/// Reads the socket into the connection's input queue. A message that isn't a valid `ClientMsg` is
/// answered with a non-fatal error; binary frames are ignored; a client that outruns the queue is hung up on.
pub(super) async fn read_task<R>(mut stream: R, in_tx: mpsc::Sender<ClientMsg>, out: mpsc::Sender<ServerMsg>) -> &'static str
where
    R: Stream<Item = Result<Message, WsError>> + Unpin,
{
    const INPUT_FULL: &str = "input queue full (browser sends faster than the host handles)";
    const STREAM_ENDED: &str = "browser closed the socket or the link broke";
    const IDLE: &str = "no message or ping from the browser for too long";
    loop {
        // The page pings every 20 s: silence for longer is a half-open socket.
        let next = match tokio::time::timeout(READ_IDLE, stream.next()).await {
            Ok(next) => next,
            Err(_) => return IDLE,
        };
        match next {
            Some(Ok(Message::Text(text))) => match serde_json::from_str::<ClientMsg>(text.as_str()) {
                // A `hello` is forwarded as it is: it never turns compression on (there is none here).
                Ok(msg) => {
                    if let Err(mpsc::error::TrySendError::Full(_)) = in_tx.try_send(msg) {
                        return INPUT_FULL;
                    }
                    if in_tx.is_closed() {
                        return STREAM_ENDED;
                    }
                }
                Err(_) => {
                    let message = tr("Messaggio non valido", "Invalid message").to_string();
                    let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                }
            },
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return STREAM_ENDED,
            // Binary, ping, pong: pings are answered by the socket itself.
            Some(Ok(_)) => {}
        }
    }
}

/// Serves one browser connection on an already upgraded WebSocket, until it or the host ends it.
pub async fn serve_web_socket<S>(app: &AppHandle, mut ws: WebSocketStream<S>, who: Option<(String, Option<String>)>)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let Some(shared) = app.try_state::<RemoteState>().map(|s| Arc::clone(&s.0)) else {
        return refuse(&mut ws).await;
    };
    let Some(shutdown) = lock(&shared.runtime).running.as_ref().map(|r| r.shutdown.subscribe()) else {
        return refuse(&mut ws).await;
    };
    let n = WEB_SEQ.fetch_add(1, Ordering::Relaxed);
    let device = Device {
        id: format!("web:{n}"),
        name: "Browser".to_string(),
        token_hash: String::new(),
        node_id: String::new(),
        created_at: now_ms(),
        last_seen_at: None,
        user: who.as_ref().map(|(user, _)| user.clone()),
        relay_ack: None,
    };
    let (sink, stream) = ws.split();
    let stop = Arc::new(tokio::sync::Notify::new());
    // Ending the session (or turning the account off) wakes this socket, which then closes.
    let _registered = match (&who, crate::headless::sessions::get()) {
        (Some((user, session)), Some(sessions)) => Some(sessions.register_socket(session.clone(), user, Arc::clone(&stop))),
        _ => None,
    };
    let wire = Wire::Web { sink: Box::pin(sink), stream: Box::pin(stream), stop };
    let started = Instant::now();
    shared.log.line(&format!("web {n}: browser connected"));
    let why = run_link(Arc::clone(&shared), wire, shutdown, device, None).await;
    shared.log.line(&format!("web {n}: closed after {} s: {why}", started.elapsed().as_secs()));
}

/// Tells a browser remote access is off, then hangs up.
async fn refuse<S>(ws: &mut WebSocketStream<S>)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let message = tr("Accesso remoto non attivo", "Remote access is off").to_string();
    if let Ok(text) = serde_json::to_string(&ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: true }) {
        let _ = ws.send(Message::Text(text.into())).await;
    }
    let _ = ws.close(None).await;
}

// ---- uploads ---------------------------------------------------------------------------------------------

/// A slot for one upload buffered in memory, shared with the iroh uploads: the HTTP handler takes it
/// before it reads the body and holds it until `web_upload` returns.
pub async fn upload_slot() -> Option<tokio::sync::SemaphorePermit<'static>> {
    preview::upload_slot().await
}

/// Stages one attachment that came over HTTP (`POST /upload`), as the `chatupload` stream does; the id
/// is what a chat `send` names it by. The caller holds an `upload_slot` and has bounded `body`.
pub async fn web_upload(app: &AppHandle, chat_id: &str, name: &str, body: Bytes) -> Result<String, String> {
    let Some(state) = app.try_state::<RemoteState>() else { return Err("Remote access is off".into()) };
    let shared = Arc::clone(&state.0);
    if lock(&shared.runtime).running.is_none() {
        return Err("Remote access is off".into());
    }
    preview::store_upload(&shared, chat_id, name.to_string(), body).await.inspect_err(|e| {
        shared.log.line(&format!("web: chat upload failed: {e}"));
    })
}

// ---- tunnels ---------------------------------------------------------------------------------------------

fn text_response(status: StatusCode, text: &'static str) -> Response<WebBody> {
    let mut res = Response::new(Full::new(Bytes::from_static(text.as_bytes())).map_err(|never| match never {}).boxed_unsync());
    *res.status_mut() = status;
    res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res
}

/// Headers that belong to one HTTP connection, not to the message passed through a tunnel.
const HOP_HEADERS: &[&str] = &["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

/// Passes one HTTP request through to a preview `target` (a loopback port, or the files of a chat or a
/// browser page) as `path_and_query`, and streams the answer back. Port blocking and the files servers'
/// own checks apply as on the iroh link. An upgrade (a dev server's WebSocket) gets 501.
pub async fn tunnel(app: &AppHandle, target: PreviewTarget, req: Request<Incoming>, path_and_query: &str, user: Option<&str>) -> Response<WebBody> {
    let Some(shared) = app.try_state::<RemoteState>().map(|s| Arc::clone(&s.0)) else {
        return text_response(StatusCode::SERVICE_UNAVAILABLE, "remote access is off");
    };
    if lock(&shared.runtime).running.is_none() {
        return text_response(StatusCode::SERVICE_UNAVAILABLE, "remote access is off");
    }
    if req.headers().contains_key(UPGRADE) {
        return text_response(StatusCode::NOT_IMPLEMENTED, "WebSocket upgrades are not tunnelled");
    }
    let Ok(uri) = path_and_query.parse::<hyper::Uri>() else {
        return text_response(StatusCode::BAD_REQUEST, "bad path");
    };
    if !preview::target_allowed(&target, user) {
        return text_response(StatusCode::NOT_FOUND, "not found");
    }
    let (io, host) = match preview::open_http_target(&shared, target).await {
        Ok(opened) => opened,
        Err((status, message)) => return text_response(status, message),
    };
    let Ok(host) = HeaderValue::from_str(&host) else { return text_response(StatusCode::BAD_REQUEST, "bad host") };
    let Ok((mut sender, connection)) = hyper::client::conn::http1::handshake::<_, Incoming>(TokioIo::new(io)).await else {
        return text_response(StatusCode::BAD_GATEWAY, "cannot talk to the target");
    };
    // Drives the connection until the answer is fully read and the sender is dropped.
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let (mut parts, body) = req.into_parts();
    parts.uri = uri;
    parts.version = Version::HTTP_11;
    for name in HOP_HEADERS {
        parts.headers.remove(*name);
    }
    parts.headers.insert(HOST, host);
    let res = match tokio::time::timeout(TUNNEL_HEAD_TIMEOUT, sender.send_request(Request::from_parts(parts, body))).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => return text_response(StatusCode::BAD_GATEWAY, "the target closed the connection"),
        Err(_) => return text_response(StatusCode::GATEWAY_TIMEOUT, "the target did not answer"),
    };
    let (mut parts, body) = res.into_parts();
    for name in HOP_HEADERS {
        parts.headers.remove(*name);
    }
    parts.headers.remove(CONNECTION);
    parts.headers.remove(TRANSFER_ENCODING);
    Response::from_parts(parts, body.map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>).boxed_unsync())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};

    /// Both ends of a WebSocket over an in-memory pipe: (server end, client end).
    async fn pair() -> (WebSocketStream<tokio::io::DuplexStream>, WebSocketStream<tokio::io::DuplexStream>) {
        let (a, b) = tokio::io::duplex(1024 * 1024);
        let config = WebSocketConfig::default().max_message_size(Some(WS_MAX_MESSAGE));
        let server = WebSocketStream::from_raw_socket(a, Role::Server, Some(config)).await;
        let client = WebSocketStream::from_raw_socket(b, Role::Client, None).await;
        (server, client)
    }

    #[tokio::test]
    async fn reader_turns_text_frames_into_client_messages() {
        let (server, mut client) = pair().await;
        let (_sink, stream) = server.split();
        let (in_tx, mut in_rx) = mpsc::channel(8);
        let (out_tx, mut out_rx) = mpsc::channel(8);
        let reader = tokio::spawn(read_task(stream, in_tx, out_tx));
        client.send(Message::Text(r#"{"t":"list"}"#.into())).await.unwrap();
        client.send(Message::Text(r#"{"t":"hello","caps":["compress","chat"]}"#.into())).await.unwrap();
        // Binary frames are ignored, bad JSON is answered without ending the connection.
        client.send(Message::Binary(vec![1, 2, 3].into())).await.unwrap();
        client.send(Message::Text("not json".into())).await.unwrap();
        client.send(Message::Text(r#"{"t":"nope"}"#.into())).await.unwrap();
        client.send(Message::Text(r#"{"t":"list"}"#.into())).await.unwrap();
        assert_eq!(in_rx.recv().await, Some(ClientMsg::List));
        assert_eq!(in_rx.recv().await, Some(ClientMsg::Hello { caps: vec!["compress".into(), "chat".into()] }));
        for _ in 0..2 {
            match out_rx.recv().await {
                Some(ServerMsg::Error { message, fatal: false, .. }) => assert!(message.contains("nvalid") || message.contains("valido")),
                other => panic!("expected an Invalid message error, got {other:?}"),
            }
        }
        assert_eq!(in_rx.recv().await, Some(ClientMsg::List));
        client.close(None).await.unwrap();
        assert_eq!(reader.await.unwrap(), "browser closed the socket or the link broke");
    }

    #[tokio::test]
    async fn reader_hangs_up_on_a_flood() {
        let (server, mut client) = pair().await;
        let (_sink, stream) = server.split();
        let (in_tx, _in_rx) = mpsc::channel(2);
        let (out_tx, _out_rx) = mpsc::channel(2);
        for _ in 0..5 {
            client.send(Message::Text(r#"{"t":"list"}"#.into())).await.unwrap();
        }
        let why = read_task(stream, in_tx, out_tx).await;
        assert!(why.starts_with("input queue full"));
    }

    #[tokio::test]
    async fn writer_sends_one_json_text_frame_per_message_then_closes() {
        let (server, mut client) = pair().await;
        let (sink, _stream) = server.split();
        let (out_tx, out_rx) = mpsc::channel(16);
        let writer = tokio::spawn(write_task(sink, out_rx));
        out_tx.send(ServerMsg::Pong).await.unwrap();
        out_tx.send(ServerMsg::Output { pty_id: "p".into(), data: "$ ".into() }).await.unwrap();
        drop(out_tx);
        let mut texts = Vec::new();
        while let Some(frame) = client.next().await {
            match frame.unwrap() {
                Message::Text(t) => texts.push(t.to_string()),
                Message::Close(_) => break,
                other => panic!("unexpected frame {other:?}"),
            }
        }
        writer.await.unwrap();
        assert_eq!(texts.len(), 2);
        assert_eq!(serde_json::from_str::<serde_json::Value>(&texts[0]).unwrap(), serde_json::json!({ "t": "pong" }));
        let output: serde_json::Value = serde_json::from_str(&texts[1]).unwrap();
        assert_eq!(output["t"], "output");
        assert_eq!(output["ptyId"], "p");
    }

    #[tokio::test]
    async fn writer_keeps_the_order_and_puts_bulk_replies_last() {
        let (server, mut client) = pair().await;
        let (sink, _stream) = server.split();
        let (out_tx, out_rx) = mpsc::channel(16);
        let bulk = ServerMsg::ViewFile { view_id: "v".into(), hash: "h".into(), path: "a".into(), offset: 0, total: 0, data: String::new() };
        for msg in [bulk, ServerMsg::Output { pty_id: "p".into(), data: "x".into() }, ServerMsg::Pong] {
            out_tx.send(msg).await.unwrap();
        }
        drop(out_tx);
        let writer = tokio::spawn(write_task(sink, out_rx));
        let mut kinds = Vec::new();
        while let Some(Ok(Message::Text(t))) = client.next().await {
            kinds.push(serde_json::from_str::<serde_json::Value>(t.as_str()).unwrap()["t"].as_str().unwrap().to_string());
        }
        writer.await.unwrap();
        assert_eq!(kinds, ["output", "pong", "viewfile"]);
    }

    #[test]
    fn oversized_messages_become_a_note() {
        let big = ServerMsg::Output { pty_id: "p".into(), data: "a".repeat(WS_MAX_SEND + 1) };
        let text = encode_text(&big).unwrap();
        assert!(text.len() < 1024);
        let note: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(note["t"], "error");
        assert_eq!(note["ptyId"], "p");
        assert!(encode_text(&ServerMsg::Pong).unwrap().contains("pong"));
    }
}
