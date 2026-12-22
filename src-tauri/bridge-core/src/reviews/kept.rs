//! Reviewer sessions kept so a re-review can continue them.
//!
//! A reviewer runs in a throwaway sandbox, and its transcript used to go with
//! it. After a finished pass Bridge keeps that one transcript file, per pull
//! request and harness, under `<data dir>/review-sessions/`. A re-review
//! copies it into its own sandbox and resumes it there. Nothing else of the
//! sandbox is kept: its home also holds the harness's credentials.
//!
//! Claude Code and Codex keep a session as one file, which is what
//! [`thread_carry`] moves between homes. The other harnesses do not, and keep
//! nothing here.
//!
//! The reviewer can write to its own home, so the file is not trusted to be
//! what it seems: a link, or a file outside the home, is refused rather than
//! read with Bridge's own access.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::store::PrKey;
use crate::thread_carry;
use crate::BridgeError;

/// The largest transcript kept. One past it costs more to replay than a fresh
/// review does.
const MAX_TRANSCRIPT_BYTES: u64 = 32 * 1024 * 1024;
/// How long a session is offered to a re-review.
const KEEP_FOR: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// A save that never finished is swept after this long.
const STAGING_FOR: Duration = Duration::from_secs(60 * 60);
const STAGING_PREFIX: &str = ".saving-";
const META_FILE: &str = "session.json";

/// The home a sandboxed `harness` keeps its sessions in, inside the
/// sandbox's output folder. None for a harness whose sessions are not kept.
pub fn sandbox_home(harness: &str, output: &Path) -> Option<PathBuf> {
    match harness {
        "claude" => Some(output.join(".claude")),
        "codex" => Some(output.join(".codex")),
        _ => None,
    }
}

/// Where one pull request's session on one harness is kept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slot {
    root: PathBuf,
    dir: PathBuf,
    harness: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    thread: String,
    head_sha: String,
    saved_at: chrono::DateTime<chrono::Utc>,
    #[serde(default)]
    usage: Option<Value>,
}

/// A session a re-review can continue.
#[derive(Debug, Clone, PartialEq)]
pub struct Kept {
    pub harness: String,
    /// The provider's id of the session.
    pub thread: String,
    /// The head it last reviewed.
    pub head: String,
    /// The last usage report it gave, which carries its running totals.
    pub usage: Option<Value>,
    dir: PathBuf,
}

fn refused(what: impl Into<String>) -> BridgeError {
    BridgeError::Invalid(what.into())
}

impl Slot {
    /// None for a harness whose sessions are not kept.
    pub fn of(root: &Path, pr: PrKey<'_>, harness: &str) -> Option<Self> {
        sandbox_home(harness, Path::new(""))?;
        let mut digest = Sha256::new();
        // GitHub names are case-insensitive, as in the store's own lookups.
        for part in [pr.host, pr.owner, pr.name] {
            digest.update(part.to_ascii_lowercase());
            digest.update([0]);
        }
        digest.update(pr.number.to_string());
        digest.update([0]);
        digest.update(harness);
        let name: String = format!("{:x}", digest.finalize()).chars().take(32).collect();
        Some(Self { root: root.to_path_buf(), dir: root.join(name), harness: harness.to_owned() })
    }

    /// The session kept here, unless it is too old or not whole.
    pub fn load(&self) -> Option<Kept> {
        let meta = read_meta(&self.dir)?;
        if expired(&meta) || !thread_carry::valid_thread_id(&meta.thread) {
            return None;
        }
        thread_carry::locate(&self.harness, &meta.thread, &self.dir, &self.dir, None)?;
        Some(Kept { harness: self.harness.clone(), thread: meta.thread, head: meta.head_sha, usage: meta.usage, dir: self.dir.clone() })
    }

    /// Keep `thread` from `home`, in place of the session kept before. The
    /// one before stays until the new one is whole.
    pub fn save(&self, home: &Path, thread: &str, head: &str, usage: Option<&Value>) -> Result<(), BridgeError> {
        fs::create_dir_all(&self.root)?;
        let staging = self.root.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4().simple()));
        let saved = self.save_through(&staging, home, thread, head, usage);
        if saved.is_err() {
            remove(&staging);
        }
        saved
    }

    fn save_through(&self, staging: &Path, home: &Path, thread: &str, head: &str, usage: Option<&Value>) -> Result<(), BridgeError> {
        let carry = thread_carry::locate(&self.harness, thread, home, staging, None)
            .ok_or_else(|| refused(format!("{} left no transcript of {thread}", self.harness)))?;
        own_file(home, &carry.source)?;
        private_dir(staging)?;
        thread_carry::copy(&carry)?;
        let meta = Meta { thread: thread.to_owned(), head_sha: head.to_owned(), saved_at: chrono::Utc::now(), usage: usage.cloned() };
        let text = serde_json::to_vec(&meta).map_err(|error| refused(error.to_string()))?;
        fs::write(staging.join(META_FILE), text)?;
        if self.dir.exists() {
            fs::remove_dir_all(&self.dir)?;
        }
        fs::rename(staging, &self.dir)?;
        Ok(())
    }
}

impl Kept {
    /// Put the transcript where the harness looks for it: under `home`, for a
    /// session that runs in `cwd`. Codex files a session by date; Claude Code
    /// files it by working directory, and every checkout is a new one.
    pub fn place(&self, home: &Path, cwd: &Path) -> Result<(), BridgeError> {
        let mut carry = thread_carry::locate(&self.harness, &self.thread, &self.dir, home, None)
            .ok_or_else(|| refused(format!("the kept transcript of {} is gone", self.thread)))?;
        if self.harness == "claude" {
            let folder = thread_carry::claude_folder(&cwd.to_string_lossy());
            carry.destination = home.join("projects").join(folder).join(format!("{}.jsonl", self.thread));
        }
        thread_carry::copy(&carry).map(|_| ())
    }
}

/// Refuse anything but a plain file of the reviewer's own, inside its home.
fn own_file(home: &Path, file: &Path) -> Result<(), BridgeError> {
    let meta = fs::symlink_metadata(file)?;
    #[cfg(unix)]
    let single = std::os::unix::fs::MetadataExt::nlink(&meta) == 1;
    #[cfg(not(unix))]
    let single = true;
    if !meta.is_file() || !single || !file.canonicalize()?.starts_with(home.canonicalize()?) {
        return Err(refused(format!("{} is not a transcript of its own", file.display())));
    }
    if meta.len() > MAX_TRANSCRIPT_BYTES {
        return Err(refused(format!("a transcript of {} bytes is too large to keep", meta.len())));
    }
    Ok(())
}

fn private_dir(dir: &Path) -> Result<(), BridgeError> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn read_meta(dir: &Path) -> Option<Meta> {
    serde_json::from_slice(&fs::read(dir.join(META_FILE)).ok()?).ok()
}

fn expired(meta: &Meta) -> bool {
    // A time in the future (the clock moved back) is not old.
    (chrono::Utc::now() - meta.saved_at).to_std().is_ok_and(|age| age > KEEP_FOR)
}

fn remove(dir: &Path) {
    if let Err(error) = fs::remove_dir_all(dir) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!("[reviews] could not remove {}: {error}", dir.display());
        }
    }
}

/// Remove sessions too old to continue, ones that cannot be read, and saves
/// that never finished. Returns how many went.
pub fn sweep(root: &Path) -> usize {
    let Ok(entries) = fs::read_dir(root) else { return 0 };
    let mut swept = 0;
    for entry in entries.flatten().filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir())) {
        let dir = entry.path();
        let gone = if entry.file_name().to_string_lossy().starts_with(STAGING_PREFIX) {
            // Another review may be saving right now.
            entry.metadata().and_then(|meta| meta.modified()).ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age > STAGING_FOR)
        } else {
            read_meta(&dir).is_none_or(|meta| expired(&meta))
        };
        if gone {
            remove(&dir);
            swept += 1;
        }
    }
    swept
}

#[cfg(test)]
#[path = "kept_tests.rs"]
mod tests;
