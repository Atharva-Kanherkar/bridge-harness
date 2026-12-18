//! Live video and input through the scrcpy server, pinned to one version:
//! the options, video framing and control messages all belong to it.

pub mod control;
pub mod input;
pub mod server;
pub mod session;
pub mod sps;
pub mod video;
