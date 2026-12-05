//! 32-byte secret keys kept in a 0600 file next to the database: the
//! attestation signing key and the evidence vault key.

use std::io::Write;
use std::path::Path;

use ring::rand::{SecureRandom, SystemRandom};
use zeroize::Zeroizing;

use crate::BridgeError;

/// Read the key at `path`; `None` when there is no file yet.
pub fn load(path: &Path, what: &str) -> Result<Option<Zeroizing<[u8; 32]>>, BridgeError> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let bytes = Zeroizing::new(bytes);
            let array: [u8; 32] = bytes.as_slice().try_into().map_err(|_| BridgeError::Invalid(format!("The {what} file is not 32 bytes.")))?;
            Ok(Some(Zeroizing::new(array)))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(BridgeError::Invalid(format!("The {what} could not be read: {error}"))),
    }
}

/// Read the key at `path`, or create it (mode 0600) when there is none.
/// Two processes racing to create it agree: the loser reads the winner's
/// file.
pub fn load_or_create(path: &Path, what: &str) -> Result<Zeroizing<[u8; 32]>, BridgeError> {
    if let Some(key) = load(path, what)? {
        return Ok(key);
    }
    let mut bytes = Zeroizing::new([0u8; 32]);
    SystemRandom::new().fill(bytes.as_mut()).map_err(|_| BridgeError::Invalid("The system random source failed.".into()))?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    match options.open(path) {
        Ok(mut file) => {
            file.write_all(bytes.as_ref()).and_then(|()| file.sync_all()).map_err(|error| BridgeError::Invalid(format!("The {what} could not be written: {error}")))?;
            Ok(bytes)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            load(path, what)?.ok_or_else(|| BridgeError::Invalid(format!("The {what} vanished while it was created.")))
        }
        Err(error) => Err(BridgeError::Invalid(format!("The {what} could not be created: {error}"))),
    }
}
