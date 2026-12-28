//! The daemon's shutdown request, and a wait for a socket that the request
//! ends. A loop blocked in [`Shutdown::wait_readable`] costs nothing until
//! there is something to read or the daemon is stopping.

use std::net::Shutdown as Half;
use std::os::fd::{AsRawFd, BorrowedFd};
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Set once, never cleared. Every waiter polls `woken` beside its own socket;
/// closing the other half of the pair makes `woken` readable for all of them,
/// now and in every later wait.
pub struct Shutdown {
    requested: AtomicBool,
    waker: UnixStream,
    woken: UnixStream,
}

/// Why a wait ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Wait {
    /// The socket has bytes, a connection to accept, or was closed.
    Readable,
    /// Shutdown was requested, and the socket has nothing to read.
    Shutdown,
    TimedOut,
}

impl Shutdown {
    pub(crate) fn new() -> std::io::Result<Shutdown> {
        let (waker, woken) = UnixStream::pair()?;
        Ok(Shutdown { requested: AtomicBool::new(false), waker, woken })
    }

    /// Ask the daemon to stop. One atomic swap and one `shutdown(2)`, so a
    /// signal handler may call it.
    pub fn request(&self) {
        if !self.requested.swap(true, Ordering::SeqCst) {
            drop(self.waker.shutdown(Half::Write));
        }
    }

    pub fn is_requested(&self) -> bool {
        self.requested.load(Ordering::SeqCst)
    }

    /// Block until `socket` is readable, shutdown is requested, or `timeout`
    /// passes. `None` waits for as long as it takes.
    pub(crate) fn wait_readable(
        &self,
        socket: BorrowedFd<'_>,
        timeout: Option<Duration>,
    ) -> std::io::Result<Wait> {
        let watch = |fd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        let mut watched = [watch(socket.as_raw_fd()), watch(self.woken.as_raw_fd())];
        let millis = timeout.map_or(-1, |timeout| {
            timeout.as_millis().clamp(1, i32::MAX as u128) as libc::c_int
        });
        // SAFETY: `watched` is a live array of two pollfds for the whole call,
        // and both descriptors are borrowed from open sockets.
        let ready = unsafe { libc::poll(watched.as_mut_ptr(), watched.len() as libc::nfds_t, millis) };
        if ready < 0 {
            let error = std::io::Error::last_os_error();
            // A signal ended the wait early; the caller checks and waits again.
            return if error.kind() == std::io::ErrorKind::Interrupted {
                Ok(Wait::TimedOut)
            } else {
                Err(error)
            };
        }
        Ok(if watched[0].revents != 0 {
            Wait::Readable
        } else if watched[1].revents != 0 {
            Wait::Shutdown
        } else {
            Wait::TimedOut
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::fd::AsFd;
    use std::sync::Arc;

    #[test]
    fn a_wait_reports_bytes_a_closed_peer_and_a_timeout() {
        let shutdown = Shutdown::new().unwrap();
        let (mut peer, socket) = UnixStream::pair().unwrap();
        let brief = Some(Duration::from_millis(20));
        assert_eq!(shutdown.wait_readable(socket.as_fd(), brief).unwrap(), Wait::TimedOut);
        peer.write_all(b"x").unwrap();
        assert_eq!(shutdown.wait_readable(socket.as_fd(), None).unwrap(), Wait::Readable);
        let (closed, socket) = UnixStream::pair().unwrap();
        drop(closed);
        assert_eq!(shutdown.wait_readable(socket.as_fd(), None).unwrap(), Wait::Readable);
    }

    #[test]
    fn a_request_ends_every_wait_without_a_timeout_and_every_later_one() {
        let shutdown = Arc::new(Shutdown::new().unwrap());
        let waiters: Vec<_> = (0..4)
            .map(|_| {
                let shutdown = shutdown.clone();
                std::thread::spawn(move || {
                    let (_peer, socket) = UnixStream::pair().unwrap();
                    shutdown.wait_readable(socket.as_fd(), None).unwrap()
                })
            })
            .collect();
        std::thread::sleep(Duration::from_millis(50));
        assert!(!shutdown.is_requested());
        shutdown.request();
        shutdown.request();
        for waiter in waiters {
            assert_eq!(waiter.join().unwrap(), Wait::Shutdown);
        }
        assert!(shutdown.is_requested());
        let (_peer, socket) = UnixStream::pair().unwrap();
        assert_eq!(shutdown.wait_readable(socket.as_fd(), None).unwrap(), Wait::Shutdown);
    }
}
