//! The picture size in an H.264 SPS (ITU-T H.264, 7.3.2.1.1). scrcpy 2.4
//! states the size once; after a rotation only the next SPS carries it.

use crate::devices::ScreenSize;

/// Profiles whose SPS has chroma, bit depth and scaling fields.
const HIGH_PROFILES: [u32; 13] = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

struct Bits<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Bits<'_> {
    fn bit(&mut self) -> Option<u32> {
        let byte = *self.bytes.get(self.at >> 3)?;
        let bit = (byte >> (7 - (self.at & 7))) & 1;
        self.at += 1;
        Some(bit.into())
    }
    fn bits(&mut self, count: u32) -> Option<u32> {
        (0..count).try_fold(0u32, |value, _| Some(value << 1 | self.bit()?))
    }
    /// Exp-Golomb ue(v).
    fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u32 << zeros) - 1 + self.bits(zeros)?)
    }
    /// Exp-Golomb se(v).
    fn se(&mut self) -> Option<i64> {
        let value = i64::from(self.ue()?);
        Some(if value % 2 == 1 { (value + 1) / 2 } else { -(value / 2) })
    }
}

pub fn picture_size(annex_b: &[u8]) -> Option<ScreenSize> {
    read(&mut Bits { bytes: &sps_payload(annex_b)?, at: 0 })
}

/// The SPS after its header, without emulation prevention bytes (00 00 03).
fn sps_payload(annex_b: &[u8]) -> Option<Vec<u8>> {
    let start = (0..annex_b.len().saturating_sub(3)).find(|&at| annex_b[at..at + 3] == [0, 0, 1] && annex_b[at + 3] & 0x1f == 7)?;
    let mut payload = Vec::new();
    let mut zeros = 0;
    for &byte in &annex_b[start + 4..] {
        if zeros >= 2 && byte == 1 {
            break;
        }
        if zeros >= 2 && byte == 3 {
            zeros = 0;
            continue;
        }
        payload.push(byte);
        zeros = if byte == 0 { zeros + 1 } else { 0 };
    }
    Some(payload)
}

fn skip_scaling_lists(bits: &mut Bits<'_>, count: usize) -> Option<()> {
    for list in 0..count {
        if bits.bit()? == 0 {
            continue;
        }
        let (mut last, mut next) = (8i64, 8i64);
        for _ in 0..if list < 6 { 16 } else { 64 } {
            if next != 0 {
                next = (last + bits.se()? + 256).rem_euclid(256);
            }
            if next != 0 {
                last = next;
            }
        }
    }
    Some(())
}

fn skip_picture_order(bits: &mut Bits<'_>) -> Option<()> {
    match bits.ue()? {
        0 => {
            bits.ue()?; // log2_max_pic_order_cnt_lsb_minus4
        }
        1 => {
            bits.bit()?;
            bits.se()?;
            bits.se()?;
            for _ in 0..bits.ue()? {
                bits.se()?;
            }
        }
        _ => {}
    }
    Some(())
}

fn read(bits: &mut Bits<'_>) -> Option<ScreenSize> {
    let profile = bits.bits(8)?;
    bits.bits(16)?; // constraint flags, level
    bits.ue()?; // seq_parameter_set_id
    let (mut chroma, mut separate_planes) = (1, 0);
    if HIGH_PROFILES.contains(&profile) {
        chroma = bits.ue()?;
        if chroma == 3 {
            separate_planes = bits.bit()?;
        }
        bits.ue()?; // bit_depth_luma_minus8
        bits.ue()?; // bit_depth_chroma_minus8
        bits.bit()?; // qpprime_y_zero_transform_bypass_flag
        if bits.bit()? == 1 {
            skip_scaling_lists(bits, if chroma == 3 { 12 } else { 8 })?;
        }
    }
    bits.ue()?; // log2_max_frame_num_minus4
    skip_picture_order(bits)?;
    bits.ue()?; // max_num_ref_frames
    bits.bit()?; // gaps_in_frame_num_value_allowed_flag
    let width = u64::from(bits.ue()?) + 1;
    let height = u64::from(bits.ue()?) + 1;
    let frame_only = bits.bit()?;
    if frame_only == 0 {
        bits.bit()?; // mb_adaptive_frame_field_flag
    }
    bits.bit()?; // direct_8x8_inference_flag
    let fields = u64::from(2 - frame_only);
    let (mut crop_x, mut crop_y) = (0, 0);
    if bits.bit()? == 1 {
        let chroma = if separate_planes == 1 { 0 } else { chroma };
        crop_x = (u64::from(bits.ue()?) + u64::from(bits.ue()?)) * if matches!(chroma, 1 | 2) { 2 } else { 1 };
        crop_y = (u64::from(bits.ue()?) + u64::from(bits.ue()?)) * if chroma == 1 { 2 } else { 1 } * fields;
    }
    let side = |blocks: u64, crop: u64| u32::try_from((blocks * 16).checked_sub(crop)?).ok().filter(|side| *side > 0);
    Some(ScreenSize { width: side(width, crop_x)?, height: side(height * fields, crop_y)? })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds a baseline SPS for a frame-only picture.
    fn sps(width: u32, height: u32) -> Vec<u8> {
        let mut bits = String::new();
        let ue = |bits: &mut String, value: u32| {
            let binary = format!("{:b}", value + 1);
            bits.push_str(&"0".repeat(binary.len() - 1));
            bits.push_str(&binary);
        };
        bits.push_str(&format!("{:08b}{:016b}", 66, 0xc01f));
        for value in [0, 0, 2, 1] {
            ue(&mut bits, value);
        }
        bits.push('0');
        let (wide, high) = (width.div_ceil(16), height.div_ceil(16));
        ue(&mut bits, wide - 1);
        ue(&mut bits, high - 1);
        bits.push_str("111");
        for value in [0, (wide * 16 - width) / 2, 0, (high * 16 - height) / 2] {
            ue(&mut bits, value);
        }
        bits.push_str("01");
        while bits.len() % 8 != 0 {
            bits.push('0');
        }
        let body = (0..bits.len()).step_by(8).map(|at| u8::from_str_radix(&bits[at..at + 8], 2).unwrap());
        [0, 0, 0, 1, 0x67].into_iter().chain(body).chain([0, 0, 0, 1, 0x68, 0xce]).collect()
    }

    #[test]
    fn reads_the_cropped_size_in_both_orientations() {
        assert_eq!(picture_size(&sps(576, 1280)), Some(ScreenSize { width: 576, height: 1280 }));
        assert_eq!(picture_size(&sps(1280, 590)), Some(ScreenSize { width: 1280, height: 590 }));
    }

    #[test]
    fn damaged_packets_are_none() {
        let whole = sps(576, 1280);
        for end in 0..10 {
            assert_eq!(picture_size(&whole[..end]), None);
        }
        assert_eq!(picture_size(&[0, 0, 1, 0x67, 0, 0, 0, 0, 0, 0, 0, 0]), None);
    }
}
