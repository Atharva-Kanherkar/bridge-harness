//! One pane's connection to a live device: video out, input in.
//!
//! A WebSocket on loopback, because the app's event channel carries JSON and
//! this is several megabits a second. Each listener serves one viewer, who
//! must name its token; any other connection is turned away.

use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::StatusCode;
use tungstenite::protocol::{Role, WebSocketConfig};
use tungstenite::{Message, WebSocket};

use super::scrcpy::control::Touch;
use super::scrcpy::input;
use super::scrcpy::session::{Session, VideoEvent};
use super::{DeviceError, Point, Result};

const CLAIM_WITHIN: Duration = Duration::from_secs(30);
/// The largest input is pasted text, under the device's 256 KiB limit.
const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;
const CONFIG: u8 = 1;
const KEY: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Begin,
    Move,
    End,
}

/// What a pane sends.
#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
enum Input {
    Touch { phase: Phase, x: f64, y: f64 },
    Press { name: String },
    Text { text: String },
    Rotate,
}

/// Turns the screen to its other orientation. Not a scrcpy message: its own
/// rotate does nothing on Android 15.
pub type Turn = Box<dyn Fn(&Session) + Send>;

/// Listen for one viewer of `session` and return the URL it connects to.
pub fn offer(session: Arc<Session>, turn: Turn) -> Result<String> {
    let failed = |error: std::io::Error| DeviceError::failed(format!("Could not open the video connection: {error}"));
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(failed)?;
    listener.set_nonblocking(true).map_err(failed)?;
    let port = listener.local_addr().map_err(failed)?.port();
    let path = format!("/{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let url = format!("ws://127.0.0.1:{port}{path}");
    std::thread::Builder::new()
        .name("device-video".into())
        .spawn(move || {
            let deadline = Instant::now() + CLAIM_WITHIN;
            while Instant::now() < deadline && session.is_open() {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if let Some(socket) = claim(stream, &path) {
                            drop(listener);
                            return serve(socket, &session, turn);
                        }
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        })
        .map_err(failed)?;
    Ok(url)
}

fn claim(stream: TcpStream, path: &str) -> Option<WebSocket<TcpStream>> {
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
    stream.set_nodelay(true).ok()?;
    #[allow(clippy::result_large_err)] // tungstenite's callback type
    let check = |request: &Request, response: Response| {
        if request.uri().path() == path {
            return Ok(response);
        }
        let mut refused = ErrorResponse::new(None);
        *refused.status_mut() = StatusCode::FORBIDDEN;
        Err(refused)
    };
    let socket = tungstenite::accept_hdr_with_config(stream, check, Some(limits())).ok()?;
    socket.get_ref().set_read_timeout(None).ok()?;
    socket.get_ref().set_write_timeout(Some(Duration::from_secs(10))).ok()?;
    Some(socket)
}

fn limits() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(MAX_INPUT_BYTES)).max_frame_size(Some(MAX_INPUT_BYTES))
}

fn serve(mut socket: WebSocket<TcpStream>, session: &Arc<Session>, turn: Turn) {
    session.viewers.fetch_add(1, Ordering::SeqCst);
    // Input has its own thread on a second handle, so a still screen never
    // holds up a touch and a slow paste never holds up video.
    if let Ok(stream) = socket.get_ref().try_clone() {
        let session = session.clone();
        std::thread::spawn(move || take_input(WebSocket::from_raw_socket(stream, Role::Server, Some(limits())), &session, &turn));
    }
    let video = session.watch();
    loop {
        let message = match video.recv_timeout(Duration::from_secs(5)) {
            Ok(VideoEvent::Size(size)) => Message::text(json!({"width": size.width, "height": size.height}).to_string()),
            Ok(VideoEvent::Frame(frame)) => {
                let mut bytes = Vec::with_capacity(frame.data.len() + 1);
                bytes.push(if frame.config { CONFIG } else { 0 } | if frame.key { KEY } else { 0 });
                bytes.extend_from_slice(&frame.data);
                Message::binary(bytes)
            }
            // A still screen sends nothing, so this is how a pane that went
            // away is noticed.
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Message::Ping(Default::default()),
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if socket.send(message).is_err() {
            break;
        }
    }
    socket.close(None).ok();
    socket.flush().ok();
    socket.get_ref().shutdown(std::net::Shutdown::Both).ok();
    session.touch_used();
    session.viewers.fetch_sub(1, Ordering::SeqCst);
}

fn take_input(mut socket: WebSocket<TcpStream>, session: &Session, turn: &Turn) {
    let mut held: Option<Point> = None;
    while let Ok(message) = socket.read() {
        let Message::Text(text) = message else {
            if message.is_close() {
                break;
            }
            continue;
        };
        let Ok(input) = serde_json::from_str(&text) else { continue };
        let sent = match input {
            Input::Touch { phase, x, y } => {
                let at = Point { x, y };
                held = (phase != Phase::End).then_some(at);
                let action = match phase {
                    Phase::Begin => Touch::Down,
                    Phase::Move => Touch::Move,
                    Phase::End => Touch::Up,
                };
                input::finger(session, action, at)
            }
            Input::Press { name } => input::press(session, &name).unwrap_or(true),
            Input::Rotate => {
                turn(session);
                true
            }
            Input::Text { text } => input::type_text(session, &text).unwrap_or(true),
        };
        if !sent {
            break;
        }
    }
    // A pane that went away mid-drag must not leave a finger on the screen.
    if let Some(at) = held {
        input::finger(session, Touch::Up, at);
    }
    socket.get_ref().shutdown(std::net::Shutdown::Both).ok();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_is_strict() {
        let read = |text: &str| serde_json::from_str::<Input>(text).ok();
        assert_eq!(read(r#"{"type":"touch","phase":"begin","x":0.5,"y":1}"#), Some(Input::Touch { phase: Phase::Begin, x: 0.5, y: 1.0 }));
        assert_eq!(read(r#"{"type":"press","name":"back"}"#), Some(Input::Press { name: "back".into() }));
        assert_eq!(read(r#"{"type":"shell","command":"reboot"}"#), None);
        assert_eq!(read(r#"{"type":"touch","phase":"begin","x":0.5}"#), None);
    }

    #[test]
    fn only_the_token_opens_the_stream() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let attempt = |path: &str| {
            let url = format!("ws://127.0.0.1:{port}{path}");
            let client = std::thread::spawn(move || tungstenite::client(url, TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap()).is_ok());
            let claimed = claim(listener.accept().unwrap().0, "/right").is_some();
            (client.join().unwrap(), claimed)
        };
        assert_eq!(attempt("/wrong"), (false, false));
        assert_eq!(attempt("/right"), (true, true));
    }
}
