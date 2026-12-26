//! scrcpy v2.4 video framing, with codec and frame metadata on.

use crate::devices::{DeviceError, Result};

/// A larger size means the stream is out of step; stop before buffering it.
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    /// Carries the SPS and PPS a decoder needs before any picture.
    pub config: bool,
    pub key: bool,
    /// Microseconds.
    pub pts: u64,
    pub data: Vec<u8>,
}

/// Width and height from the 12 byte codec header.
pub fn parse_meta(bytes: &[u8; 12]) -> (u32, u32) {
    let word = |at: usize| u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    (word(4), word(8))
}

/// Read one frame, waiting for all of it.
pub fn read_frame(input: &mut impl std::io::Read) -> Result<Frame> {
    let ended = |error: std::io::Error| DeviceError::failed(format!("The video stream ended: {error}"));
    let (mut stamp, mut size) = ([0; 8], [0; 4]);
    input.read_exact(&mut stamp).and_then(|()| input.read_exact(&mut size)).map_err(ended)?;
    let (stamp, size) = (u64::from_be_bytes(stamp), u32::from_be_bytes(size) as usize);
    if size > MAX_FRAME_BYTES {
        return Err(DeviceError::failed(format!("The video stream is out of step: a frame of {size} bytes")));
    }
    let mut data = vec![0; size];
    input.read_exact(&mut data).map_err(ended)?;
    // The top two bits are flags.
    Ok(Frame { config: stamp >> 63 == 1, key: (stamp >> 62) & 1 == 1, pts: stamp & ((1 << 62) - 1), data })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(stamp: u64, data: &[u8]) -> Vec<u8> {
        [&stamp.to_be_bytes()[..], &(data.len() as u32).to_be_bytes(), data].concat()
    }

    #[test]
    fn reads_flags_and_data_in_order() {
        let stream = [frame(1 << 63, &[0, 0, 0, 1]), frame(1 << 62 | 123, &[1, 2, 3])].concat();
        let mut input = stream.as_slice();
        assert_eq!(read_frame(&mut input).unwrap(), Frame { config: true, key: false, pts: 0, data: vec![0, 0, 0, 1] });
        assert_eq!(read_frame(&mut input).unwrap(), Frame { config: false, key: true, pts: 123, data: vec![1, 2, 3] });
        assert!(read_frame(&mut input).is_err());
    }

    #[test]
    fn a_desynced_size_is_refused_before_it_is_buffered() {
        let header = [&0u64.to_be_bytes()[..], &(64u32 * 1024 * 1024).to_be_bytes()].concat();
        assert!(read_frame(&mut header.as_slice()).unwrap_err().message.contains("out of step"));
    }
}
