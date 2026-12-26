//! Outgoing WebSockets, over TLS with the platform's trust store: live notes
//! to Bridge Cloud, and the Slack bot to Slack.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpenError {
    /// The server answered the upgrade with this status instead.
    Http(u16),
    Unreachable,
}

/// A TCP stream, with TLS for a secure address.
pub(crate) enum Stream {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl Stream {
    pub fn tcp(&self) -> &TcpStream {
        match self {
            Self::Plain(stream) => stream,
            Self::Tls(stream) => &stream.sock,
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.read(buf),
            Self::Tls(stream) => stream.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.write(buf),
            Self::Tls(stream) => stream.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(stream) => stream.flush(),
            Self::Tls(stream) => stream.flush(),
        }
    }
}

/// Open `url` (`https`/`wss`, or `http`/`ws` without TLS) with `headers`. A
/// read then waits at most `read_wait`. No header or address reaches an error.
pub(crate) fn open(url: &str, headers: &[(&'static str, String)], read_wait: Duration) -> Result<tungstenite::WebSocket<Stream>, OpenError> {
    use tungstenite::client::IntoClientRequest;
    let unreachable = |_| OpenError::Unreachable;
    let parsed = reqwest::Url::parse(url).map_err(|_| OpenError::Unreachable)?;
    let tls = match parsed.scheme() {
        "https" | "wss" => true,
        "http" | "ws" => false,
        _ => return Err(OpenError::Unreachable),
    };
    let host = parsed.host_str().ok_or(OpenError::Unreachable)?.to_owned();
    let port = parsed.port_or_known_default().ok_or(OpenError::Unreachable)?;
    let mut addresses = (host.as_str(), port).to_socket_addrs().map_err(unreachable)?;
    let tcp = addresses.find_map(|address| TcpStream::connect_timeout(&address, DIAL_TIMEOUT).ok()).ok_or(OpenError::Unreachable)?;
    drop(tcp.set_nodelay(true));
    tcp.set_read_timeout(Some(HANDSHAKE_TIMEOUT)).map_err(unreachable)?;
    let stream = if tls {
        use rustls_platform_verifier::BuilderVerifierExt;
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .and_then(|builder| builder.with_platform_verifier())
            .map_err(|_| OpenError::Unreachable)?
            .with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host).map_err(|_| OpenError::Unreachable)?;
        let connection = rustls::ClientConnection::new(Arc::new(config), name).map_err(|_| OpenError::Unreachable)?;
        Stream::Tls(Box::new(rustls::StreamOwned::new(connection, tcp)))
    } else {
        Stream::Plain(tcp)
    };
    let ws_url = format!("{}{}", if tls { "wss" } else { "ws" }, &url[parsed.scheme().len()..]);
    let mut request = ws_url.into_client_request().map_err(|_| OpenError::Unreachable)?;
    for (name, value) in headers {
        request.headers_mut().insert(*name, value.parse().map_err(|_| OpenError::Unreachable)?);
    }
    let (socket, _) = tungstenite::client::client(request, stream).map_err(|error| match error {
        tungstenite::HandshakeError::Failure(tungstenite::Error::Http(response)) => OpenError::Http(response.status().as_u16()),
        _ => OpenError::Unreachable,
    })?;
    socket.get_ref().tcp().set_read_timeout(Some(read_wait)).map_err(unreachable)?;
    Ok(socket)
}
