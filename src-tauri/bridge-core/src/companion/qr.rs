//! The pairing link as a QR code the page draws itself, so no image and no
//! third-party renderer is involved.

use crate::BridgeError;
use qrcode::{Color, EcLevel, QrCode};

/// One string per row, `1` for a dark module, no quiet zone.
pub(crate) fn matrix(text: &str) -> Result<Vec<String>, BridgeError> {
    let code = QrCode::with_error_correction_level(text.as_bytes(), EcLevel::M)
        .map_err(|error| BridgeError::Invalid(format!("Bridge could not draw the pairing code: {error}")))?;
    let width = code.width();
    Ok(code
        .to_colors()
        .chunks(width)
        .map(|row| row.iter().map(|color| if *color == Color::Dark { '1' } else { '0' }).collect())
        .collect())
}
