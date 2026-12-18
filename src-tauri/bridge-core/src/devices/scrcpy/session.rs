//! One device's live scrcpy session: deploy, connect, then fan video out and
//! carry control messages back.

use std::io::{BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use super::video::{self, Frame};
use super::{server, sps};
use crate::devices::android::runner::{on_device, Runner, DEFAULT_TIMEOUT};
use crate::devices::android::sdk::AndroidSdk;
use crate::devices::{DeviceError, DeviceErrorCode, Result, ScreenSize};

const DEVICE_JAR: &str = "/data/local/tmp/scrcpy-server.jar";
const MAX_SIZE: u32 = 1280;
const CONNECT_ATTEMPTS: u32 = 100;
const CONNECT_PAUSE: Duration = Duration::from_millis(100);
/// Frames replayed to a viewer that joins late, counted from a key frame.
const MAX_REPLAY: usize = 120;
/// How far a viewer may fall behind before it is cut off. It reconnects and
/// gets the replay, which is better than decoding from a gap.
const VIEWER_BACKLOG: usize = MAX_REPLAY * 2 + 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VideoEvent {
    Size(ScreenSize),
    Frame(Arc<Frame>),
}

/// What viewers see: the size, decoder config and current picture group are
/// kept for whoever joins late.
#[derive(Default)]
struct Hub {
    size: Option<ScreenSize>,
    config: Option<Arc<Frame>>,
    group: Vec<Arc<Frame>>,
    viewers: Vec<SyncSender<VideoEvent>>,
    closed: bool,
}

impl Hub {
    fn send(&mut self, event: &VideoEvent) {
        self.viewers.retain(|viewer| viewer.try_send(event.clone()).is_ok());
    }

    fn resize(&mut self, size: ScreenSize) {
        if self.size != Some(size) {
            self.size = Some(size);
            self.send(&VideoEvent::Size(size));
        }
    }

    fn push(&mut self, frame: Frame) {
        // The encoder restarts with a new SPS when the device rotates.
        if let Some(size) = frame.config.then(|| sps::picture_size(&frame.data)).flatten() {
            self.resize(size);
        }
        let frame = Arc::new(frame);
        if frame.config {
            self.config = Some(frame.clone());
        } else if frame.key {
            self.group = vec![frame.clone()];
        } else if !self.group.is_empty() {
            self.group.push(frame.clone());
            if self.group.len() > MAX_REPLAY {
                self.group.remove(1);
            }
        }
        self.send(&VideoEvent::Frame(frame));
    }

    fn watch(&mut self) -> Receiver<VideoEvent> {
        let (send, receive) = sync_channel(VIEWER_BACKLOG);
        if self.closed {
            return receive;
        }
        let replay = self.size.map(VideoEvent::Size).into_iter().chain(self.config.iter().chain(&self.group).cloned().map(VideoEvent::Frame));
        for event in replay {
            send.try_send(event).ok();
        }
        self.viewers.push(send);
        receive
    }
}

pub struct Session {
    serial: String,
    hub: Mutex<Hub>,
    control: Mutex<Option<TcpStream>>,
    /// Held for one whole input, so a gesture and typed text never mix.
    pub(super) input: Mutex<Option<Instant>>,
    /// Panes showing this device now, and when it was last used without one.
    pub(in crate::devices) viewers: AtomicUsize,
    used: Mutex<Instant>,
    /// Both sockets and the server end together.
    teardown: Mutex<Option<Teardown>>,
}

struct Teardown {
    server: Child,
    video: Option<TcpStream>,
    forward: Box<dyn FnOnce() + Send>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn helper(message: impl Into<String>) -> DeviceError {
    DeviceError::new(DeviceErrorCode::HelperFailed, message)
}

impl Session {
    pub fn start(runner: Arc<dyn Runner>, sdk: &AndroidSdk, serial: &str, jar: &Path) -> Result<Arc<Self>> {
        let jar = jar.to_str().ok_or_else(|| helper("The scrcpy server path is not valid text."))?;
        runner.run(&sdk.adb, &on_device(serial, &["push", jar, DEVICE_JAR]), DEFAULT_TIMEOUT).ensure_ok("scrcpy server push")?;
        // scrcpy wants a 31 bit id as eight hex digits.
        let id = format!("{:08x}", uuid::Uuid::new_v4().as_u128() as u32 & 0x7fff_ffff);
        let forwarded = runner.run(&sdk.adb, &on_device(serial, &["forward", "tcp:0", &format!("localabstract:scrcpy_{id}")]), DEFAULT_TIMEOUT).ensure_ok("scrcpy port forward")?;
        let port: u16 = forwarded.stdout.trim().parse().map_err(|_| helper("adb did not return a local port for scrcpy."))?;
        let forward = {
            let (runner, adb, serial) = (runner.clone(), sdk.adb.clone(), serial.to_owned());
            Box::new(move || {
                runner.run(&adb, &on_device(&serial, &["forward", "--remove", &format!("tcp:{port}")]), Duration::from_secs(10));
            })
        };
        let spawned = Command::new(&sdk.adb).args(server_args(serial, &id)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
        let server = match spawned {
            Ok(server) => server,
            Err(error) => {
                forward();
                return Err(helper(format!("Could not start scrcpy: {error}")));
            }
        };
        let session = Arc::new(Self {
            serial: serial.to_owned(),
            hub: Mutex::default(),
            control: Mutex::default(),
            input: Mutex::default(),
            viewers: AtomicUsize::new(0),
            used: Mutex::new(Instant::now()),
            teardown: Mutex::new(Some(Teardown { server, video: None, forward })),
        });
        match session.connect(port) {
            Ok(video) => {
                let reader = session.clone();
                std::thread::spawn(move || reader.pump(video));
                Ok(session)
            }
            Err(error) => {
                session.close();
                Err(error)
            }
        }
    }

    /// The first socket is video, the second control. adb accepts a
    /// connection before scrcpy listens, so only the server's first byte
    /// proves the video socket.
    fn connect(&self, port: u16) -> Result<BufReader<TcpStream>> {
        let video = self.first_byte(port)?;
        let control = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).map_err(|error| helper(format!("Could not open scrcpy's control channel: {error}")))?;
        // Touches are tiny; Nagle would hold them back.
        control.set_nodelay(true).ok();
        control.set_write_timeout(Some(Duration::from_secs(5))).ok();
        if let Ok(mut unread) = control.try_clone() {
            // Device messages are unused, but unread ones would back up.
            std::thread::spawn(move || std::io::copy(&mut unread, &mut std::io::sink()));
        }
        *lock(&self.control) = Some(control);
        if let Some(teardown) = lock(&self.teardown).as_mut() {
            teardown.video = video.try_clone().ok();
        }
        video.set_read_timeout(Some(Duration::from_secs(10))).ok();
        let mut video = BufReader::with_capacity(256 * 1024, video);
        let (mut name, mut codec) = ([0; 64], [0; 12]);
        video.read_exact(&mut name).and_then(|()| video.read_exact(&mut codec)).map_err(|error| helper(format!("scrcpy's video did not start: {error}")))?;
        let (width, height) = video::parse_meta(&codec);
        lock(&self.hub).resize(ScreenSize { width, height });
        // A still screen sends nothing for as long as it is still.
        video.get_ref().set_read_timeout(None).ok();
        Ok(video)
    }

    fn first_byte(&self, port: u16) -> Result<TcpStream> {
        for _ in 0..CONNECT_ATTEMPTS {
            if let Ok(mut socket) = TcpStream::connect((Ipv4Addr::LOCALHOST, port)) {
                socket.set_read_timeout(Some(Duration::from_secs(2))).ok();
                if socket.read_exact(&mut [0]).is_ok() {
                    return Ok(socket);
                }
            }
            let exited = lock(&self.teardown).as_mut().is_none_or(|teardown| !matches!(teardown.server.try_wait(), Ok(None)));
            if exited {
                return Err(helper("scrcpy stopped before its video started."));
            }
            std::thread::sleep(CONNECT_PAUSE);
        }
        Err(helper("scrcpy's video did not start."))
    }

    fn pump(&self, mut video: BufReader<TcpStream>) {
        while let Ok(frame) = video::read_frame(&mut video) {
            lock(&self.hub).push(frame);
        }
        self.close();
    }

    pub fn serial(&self) -> &str {
        &self.serial
    }

    /// The size touches must carry: the server drops one sized for another frame.
    pub fn size(&self) -> Option<ScreenSize> {
        lock(&self.hub).size
    }

    /// Video from the current key frame on. The channel ends with the session.
    pub fn watch(&self) -> Receiver<VideoEvent> {
        lock(&self.hub).watch()
    }

    pub fn touch_used(&self) {
        *lock(&self.used) = Instant::now();
    }

    /// No pane shows it, and nothing has used it for `limit`.
    pub fn is_idle(&self, limit: Duration) -> bool {
        self.viewers.load(Ordering::SeqCst) == 0 && lock(&self.used).elapsed() >= limit
    }

    pub fn is_open(&self) -> bool {
        !lock(&self.hub).closed
    }

    /// False once the control channel is gone, so a caller can use adb.
    pub fn send(&self, message: &[u8]) -> bool {
        let mut control = lock(&self.control);
        let sent = control.as_mut().is_some_and(|socket| socket.write_all(message).is_ok());
        if !sent {
            *control = None;
        }
        sent
    }

    pub fn close(&self) {
        {
            let mut hub = lock(&self.hub);
            hub.closed = true;
            hub.viewers.clear();
            hub.group.clear();
        }
        if let Some(control) = lock(&self.control).take() {
            control.shutdown(std::net::Shutdown::Both).ok();
        }
        let teardown = lock(&self.teardown).take();
        if let Some(mut teardown) = teardown {
            if let Some(video) = teardown.video {
                video.shutdown(std::net::Shutdown::Both).ok();
            }
            teardown.server.kill().ok();
            teardown.server.wait().ok();
            (teardown.forward)();
        }
    }
}

fn server_args(serial: &str, id: &str) -> Vec<String> {
    let (class_path, scid, max_size) = (format!("CLASSPATH={DEVICE_JAR}"), format!("scid={id}"), format!("max_size={MAX_SIZE}"));
    on_device(serial, &[
        "shell", &class_path, "app_process", "/", "com.genymobile.scrcpy.Server", server::VERSION, &scid, "log_level=info", "tunnel_forward=true", "audio=false", "control=true", "cleanup=true",
        // Off, so a copy on the device never replaces the person's clipboard.
        "clipboard_autosync=false", "video_codec=h264", &max_size,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(pts: u64, config: bool, key: bool) -> Frame {
        Frame { config, key, pts, data: vec![] }
    }

    fn stamps(viewer: &Receiver<VideoEvent>) -> Vec<u64> {
        viewer.try_iter().filter_map(|event| if let VideoEvent::Frame(frame) = event { Some(frame.pts) } else { None }).collect()
    }

    #[test]
    fn a_late_viewer_starts_from_the_config_and_the_last_key_frame() {
        let mut hub = Hub::default();
        hub.push(frame(0, true, false));
        for (pts, key) in [(1, true), (2, false), (3, true), (4, false)] {
            hub.push(frame(pts, false, key));
        }
        let viewer = hub.watch();
        assert_eq!(stamps(&viewer), [0, 3, 4]);
        hub.push(frame(5, false, false));
        assert_eq!(stamps(&viewer), [5]);
    }

    #[test]
    fn a_long_group_keeps_its_key_frame() {
        let mut hub = Hub::default();
        hub.push(frame(0, false, true));
        for pts in 1..=500 {
            hub.push(frame(pts, false, false));
        }
        let replay = stamps(&hub.watch());
        assert_eq!((replay.len(), replay[0], *replay.last().unwrap()), (MAX_REPLAY, 0, 500));
    }

    #[test]
    fn a_stalled_viewer_is_cut_off_and_others_keep_going() {
        let mut hub = Hub::default();
        let stalled = hub.watch();
        let live = hub.watch();
        for pts in 0..(VIEWER_BACKLOG as u64 + 10) {
            hub.push(frame(pts, false, pts == 0));
            assert_eq!(stamps(&live), [pts]);
        }
        assert_eq!(hub.viewers.len(), 1);
        assert_eq!(stalled.iter().count(), VIEWER_BACKLOG);
    }

    #[test]
    fn a_closed_session_ends_at_once() {
        let mut hub = Hub { closed: true, ..Default::default() };
        assert!(hub.watch().recv().is_err());
    }
}
