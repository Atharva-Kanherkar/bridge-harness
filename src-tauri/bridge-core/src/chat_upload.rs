//! Files a person sends a chat from another device, such as a paired phone.
//!
//! The Mac cannot read the phone's disk, so the phone hands over the bytes and
//! the next message mentions the saved path, the way a file picked on the Mac
//! is mentioned. Every file lands in its own folder under the data dir's
//! `uploads/<session>/`, so a name never reaches another chat's files, a
//! folder outside the data dir, or an earlier upload with the same name.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use bridge_protocol::messages as wire;
use uuid::Uuid;

use crate::runtime::BridgeCore;
use crate::{store, BridgeError};

/// The largest file one upload may carry. Its base64 form still fits the
/// daemon's 32 MiB frame.
pub const MAX_UPLOAD_BYTES: usize = 16 * 1024 * 1024;

/// The longest name kept, in bytes. macOS refuses a name over 255.
const MAX_NAME_BYTES: usize = 200;

pub fn save(core: &Arc<BridgeCore>, params: &wire::SaveChatUploadParams) -> Result<wire::SaveChatUploadResult, BridgeError> {
    let name = safe_name(&params.name)?;
    // Base64 is 4 bytes for every 3; refuse a long one before decoding it.
    if params.data.len() > MAX_UPLOAD_BYTES.div_ceil(3) * 4 {
        return Err(too_large());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(params.data.as_bytes())
        .map_err(|_| BridgeError::Invalid("The file did not arrive whole. Try again.".into()))?;
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Err(too_large());
    }
    {
        let db = core.try_db()?;
        if store::session(&db, &params.session_id)?.is_none() {
            return Err(BridgeError::Invalid(format!("No chat {} on this Mac.", params.session_id)));
        }
    }
    let folder = uploads_root(core)?.join(folder_part(&params.session_id)?).join(Uuid::now_v7().to_string());
    std::fs::create_dir_all(&folder)?;
    let path = folder.join(name);
    std::fs::write(&path, bytes)?;
    Ok(wire::SaveChatUploadResult { path: path.to_string_lossy().into_owned() })
}

fn too_large() -> BridgeError {
    BridgeError::Invalid(format!("That file is over {} MB. Send a smaller one.", MAX_UPLOAD_BYTES / (1024 * 1024)))
}

fn uploads_root(core: &BridgeCore) -> Result<PathBuf, BridgeError> {
    let data_dir = core
        .database_path
        .parent()
        .ok_or_else(|| BridgeError::Invalid("Bridge's data folder is unknown.".into()))?;
    Ok(data_dir.join("uploads"))
}

/// A session id as one folder name. Ids are UUIDs or slugs, so anything else
/// is refused instead of being turned into a path.
fn folder_part(session_id: &str) -> Result<&str, BridgeError> {
    let plain = !session_id.is_empty()
        && session_id.len() <= 128
        && session_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if plain { Ok(session_id) } else { Err(BridgeError::Invalid("That chat id cannot name a folder.".into())) }
}

/// The name as one plain file name: no folders, no `.` or `..`, no control
/// characters, not hidden, and short enough for the disk.
fn safe_name(name: &str) -> Result<String, BridgeError> {
    let refused = || BridgeError::Invalid(format!("“{name}” cannot be a file name. Rename it and try again."));
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.chars().any(|c| c == '/' || c == '\\' || c == ':' || c.is_control())
        || Path::new(trimmed).file_name().and_then(|part| part.to_str()) != Some(trimmed)
    {
        return Err(refused());
    }
    if trimmed.len() <= MAX_NAME_BYTES {
        return Ok(trimmed.to_owned());
    }
    // Keep the extension, so the agent still knows what kind of file it is.
    let extension = Path::new(trimmed).extension().and_then(|ext| ext.to_str()).filter(|ext| ext.len() <= 16);
    let budget = MAX_NAME_BYTES - extension.map_or(0, |ext| ext.len() + 1);
    let mut stem = String::new();
    for c in trimmed.chars() {
        if stem.len() + c.len_utf8() > budget {
            break;
        }
        stem.push(c);
    }
    Ok(match extension { Some(ext) => format!("{stem}.{ext}"), None => stem })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::PoisonError;

    fn chat() -> (tempfile::TempDir, Arc<BridgeCore>) {
        let scratch = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(scratch.path()));
        core.db
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .execute("INSERT INTO sessions(id,harness,label,status,metric_source) VALUES('chat-1','claude','Chat','idle','reported')", [])
            .unwrap();
        (scratch, core)
    }

    fn upload(session_id: &str, name: &str, bytes: &[u8]) -> wire::SaveChatUploadParams {
        wire::SaveChatUploadParams {
            session_id: session_id.into(),
            name: name.into(),
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
        }
    }

    #[test]
    fn a_file_lands_in_its_own_folder_under_the_chats_uploads() {
        let (_scratch, core) = chat();
        let first = save(&core, &upload("chat-1", "notes.txt", b"hello")).unwrap();
        let second = save(&core, &upload("chat-1", "notes.txt", b"again")).unwrap();
        let root = core.database_path.parent().unwrap().join("uploads").join("chat-1");
        for (saved, bytes) in [(&first, &b"hello"[..]), (&second, &b"again"[..])] {
            let path = Path::new(&saved.path);
            assert!(path.starts_with(&root), "{}", saved.path);
            assert_eq!(path.file_name().unwrap(), "notes.txt");
            assert_eq!(std::fs::read(path).unwrap(), bytes);
        }
        assert_ne!(first.path, second.path, "the same name never overwrites an earlier upload");
    }

    #[test]
    fn a_name_never_leaves_its_folder() {
        let (_scratch, core) = chat();
        for name in ["../escape.txt", "a/b.txt", "..", ".", "", "  ", ".hidden", "a\\b", "bad\nname", "c:d"] {
            let refused = save(&core, &upload("chat-1", name, b"x")).unwrap_err();
            assert!(matches!(refused, BridgeError::Invalid(_)), "{name:?}: {refused}");
        }
        for id in ["../other", "a/b", ""] {
            assert!(save(&core, &upload(id, "f.txt", b"x")).is_err(), "{id:?}");
        }
    }

    #[test]
    fn an_unknown_chat_or_broken_data_is_refused() {
        let (_scratch, core) = chat();
        assert!(save(&core, &upload("missing", "f.txt", b"x")).unwrap_err().to_string().contains("No chat"));
        let mut broken = upload("chat-1", "f.txt", b"x");
        broken.data = "not base64!".into();
        assert!(save(&core, &broken).unwrap_err().to_string().contains("did not arrive whole"));
    }

    #[test]
    fn a_file_over_the_limit_is_refused_before_it_is_written() {
        let (_scratch, core) = chat();
        let refused = save(&core, &upload("chat-1", "big.bin", &vec![0; MAX_UPLOAD_BYTES + 1])).unwrap_err();
        assert!(refused.to_string().contains("over 16 MB"), "{refused}");
        assert!(!core.database_path.parent().unwrap().join("uploads").exists());
        assert!(save(&core, &upload("chat-1", "fits.bin", &vec![0; MAX_UPLOAD_BYTES])).is_ok());
    }

    #[test]
    fn a_long_name_is_cut_but_keeps_its_extension() {
        let long = format!("{}.pdf", "é".repeat(300));
        let kept = safe_name(&long).unwrap();
        assert!(kept.len() <= MAX_NAME_BYTES, "{}", kept.len());
        assert!(kept.ends_with(".pdf"));
        assert_eq!(safe_name("  report.pdf ").unwrap(), "report.pdf");
    }
}
