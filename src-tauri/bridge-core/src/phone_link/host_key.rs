//! The Mac's static X25519 key for the phone link. Phones pin its public half
//! from the QR code, so it must survive restarts and must never be replaced
//! behind the person's back: a file that looks wrong is refused, not
//! regenerated. Only `phone/reset_phone_link` makes a new one.

use crate::BridgeError;
use bridge_phone_link::HostKey;
use rand_core::OsRng;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub const FILE_NAME: &str = "phone-link-host.key";

pub(crate) fn path(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE_NAME)
}

/// The key on disk, made on first use.
pub(crate) fn load_or_create(data_dir: &Path) -> Result<HostKey, BridgeError> {
    match read(data_dir)? {
        Some(key) => Ok(key),
        None => replace(data_dir),
    }
}

/// `None` when there is no file yet.
pub(crate) fn read(data_dir: &Path) -> Result<Option<HostKey>, BridgeError> {
    let path = path(data_dir);
    let mut file = match OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(refused(&path, &error.to_string())),
    };
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(refused(&path, "it is not a regular file"));
    }
    if meta.permissions().mode() & 0o077 != 0 {
        return Err(refused(&path, "other accounts on this Mac can read it"));
    }
    if meta.len() != 32 {
        return Err(refused(&path, "it is not 32 bytes long"));
    }
    let mut secret = Zeroizing::new([0u8; 32]);
    file.read_exact(&mut secret[..])?;
    Ok(Some(HostKey::from_bytes(*secret)))
}

/// A new key, written whole or not at all, readable by this account only.
pub(crate) fn replace(data_dir: &Path) -> Result<HostKey, BridgeError> {
    fs::create_dir_all(data_dir)?;
    let key = HostKey::generate(&mut OsRng);
    let target = path(data_dir);
    let staging = data_dir.join(format!(".{FILE_NAME}.{}", uuid::Uuid::now_v7()));
    let written = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&staging)?;
        file.write_all(&key.to_bytes()[..])?;
        file.sync_all()?;
        fs::rename(&staging, &target)
    })();
    if let Err(error) = written {
        drop(fs::remove_file(&staging));
        return Err(error.into());
    }
    Ok(key)
}

fn refused(path: &Path, why: &str) -> BridgeError {
    BridgeError::Invalid(format!(
        "Bridge will not use the phone link key at {} because {why}. Reset phone pairing in Settings > iPhone to make a new one.",
        path.display()
    ))
}
