//! The scrcpy server file: fetched once, checked by hash, and kept.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::devices::{DeviceError, DeviceErrorCode, Result};

pub const VERSION: &str = "2.4";
const URL: &str = "https://github.com/Genymobile/scrcpy/releases/download/v2.4/scrcpy-server-v2.4";
/// This file runs on the person's phone, so its exact bytes are pinned.
const SHA256: &str = "93c272b7438605c055e127f7444064ed78fa9ca49f81156777fd201e79ce7ba3";
const MAX_BYTES: u64 = 4 * 1024 * 1024;

/// The verified server file under `data_dir`, downloading it when needed.
pub fn ensure(data_dir: &Path) -> Result<PathBuf> {
    ensure_with(data_dir, SHA256, download)
}

fn ensure_with(data_dir: &Path, sha256: &str, fetch: impl FnOnce() -> std::result::Result<Vec<u8>, String>) -> Result<PathBuf> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let directory = data_dir.join("scrcpy");
    let path = directory.join(format!("scrcpy-server-v{VERSION}.jar"));
    let matches = |bytes: &[u8]| Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect::<String>() == sha256;
    if std::fs::read(&path).is_ok_and(|bytes| matches(&bytes)) {
        return Ok(path);
    }
    let failed = |why: String| DeviceError::new(DeviceErrorCode::HelperFailed, format!("Could not get the scrcpy server: {why}"));
    let bytes = fetch().map_err(failed)?;
    if !matches(&bytes) {
        return Err(failed("the download did not match its expected checksum".into()));
    }
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(&directory)?;
        let mut staged = tempfile::NamedTempFile::new_in(&directory)?;
        std::io::Write::write_all(&mut staged, &bytes)?;
        staged.persist(&path)?;
        Ok(())
    };
    write().map_err(|error| failed(error.to_string()))?;
    Ok(path)
}

fn download() -> std::result::Result<Vec<u8>, String> {
    let text = |error: reqwest::Error| error.to_string();
    let client = reqwest::blocking::Client::builder().https_only(true).timeout(Duration::from_secs(60)).build().map_err(text)?;
    let response = client.get(URL).send().and_then(reqwest::blocking::Response::error_for_status).map_err(text)?;
    let mut bytes = Vec::new();
    response.take(MAX_BYTES).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[test]
    fn a_verified_file_is_fetched_once() {
        let data = tempfile::tempdir().unwrap();
        let path = ensure_with(data.path(), ABC, || Ok(b"abc".to_vec())).unwrap();
        assert_eq!(ensure_with(data.path(), ABC, || panic!("fetched twice")).unwrap(), path);
    }

    #[test]
    fn changed_bytes_are_never_kept_or_used() {
        let data = tempfile::tempdir().unwrap();
        assert!(ensure_with(data.path(), ABC, || Ok(b"evil".to_vec())).unwrap_err().message.contains("checksum"));
        let path = ensure_with(data.path(), ABC, || Ok(b"abc".to_vec())).unwrap();
        std::fs::write(&path, b"evil").unwrap();
        ensure_with(data.path(), ABC, || Ok(b"abc".to_vec())).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"abc");
    }
}
