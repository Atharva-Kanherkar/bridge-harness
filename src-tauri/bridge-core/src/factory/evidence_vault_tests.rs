use bridge_protocol::messages::FactoryEvidenceRemote;

use super::*;
use crate::factory::store::scheduling_tests::{building, sha};
use crate::factory::store::tests::{at, memory_db, solo};

struct World {
    _dir: tempfile::TempDir,
    db: Connection,
    vault: LocalEncryptedVault,
    run: FactoryRun,
    task: String,
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let db = memory_db();
    let (run, tasks) = building(&db, &[("a", &[])]);
    let vault = LocalEncryptedVault::beside(&dir.path().join("bridge.sqlite3"));
    World { task: tasks[0].id.clone(), _dir: dir, db, vault, run }
}

impl World {
    fn put(&self, commit: &str, kind: FactoryEvidenceKind, content_type: &str, bytes: &[u8], now: DateTime<Utc>) -> Result<FactoryEvidence, FactoryError> {
        let put = PutArtifact {
            run: &self.run,
            retention_days: 30,
            task_id: &self.task,
            commit_sha: commit,
            kind,
            name: "gate-unit.log",
            content_type,
            bytes,
            actor: "system:verifier",
        };
        self.vault.put_scrubbed(&self.db, &Scrubber::new(["proxy-pass-7f3a9c2e1b".to_owned()]), &put, now)
    }

    fn log(&self, commit: &str, text: &str) -> FactoryEvidence {
        self.put(commit, FactoryEvidenceKind::Log, "text/plain", text.as_bytes(), at(10)).unwrap()
    }

    fn files(&self) -> Vec<std::path::PathBuf> {
        let mut found = Vec::new();
        let Ok(owners) = std::fs::read_dir(&self.vault.root) else { return found };
        for owner in owners {
            for file in std::fs::read_dir(owner.unwrap().path()).unwrap() {
                found.push(file.unwrap().path());
            }
        }
        found
    }
}

#[test]
fn an_artifact_round_trips_scrubbed_and_encrypted() {
    let w = world();
    let row = w.log(&sha('a'), "ok 1 sums\nproxy proxy-pass-7f3a9c2e1b\nmail ada@example.com\n");
    assert_eq!(row.remote, FactoryEvidenceRemote::Pending, "an upload is queued");
    assert_eq!(row.redactions.get("known"), Some(&1));
    assert_eq!(row.redactions.get("email"), Some(&1));
    assert_eq!(row.expires_at, store::stamp(at(10) + Duration::days(30)));

    let (read, bytes) = w.vault.read(&w.db, &solo(), &row.id, at(11)).unwrap();
    assert_eq!(read, row);
    let text = String::from_utf8(bytes).unwrap();
    assert_eq!(text, "ok 1 sums\nproxy [redacted]\nmail [redacted:email]\n");
    assert_eq!(row.sha256, sha256_hex(text.as_bytes()), "the digest is of the scrubbed bytes");
    assert_eq!(row.size, text.len() as u64);

    let files = w.files();
    assert_eq!(files.len(), 1);
    let raw = std::fs::read(&files[0]).unwrap();
    assert!(raw.starts_with(b"BEV1"));
    assert!(!raw.windows(4).any(|window| window == b"sums"), "the file is ciphertext");

    let outbox = store::list_outbox(&w.db, &w.run.id).unwrap();
    assert!(outbox.iter().any(|item| item.kind == store::OUTBOX_UPLOAD_EVIDENCE && item.payload["evidenceId"] == row.id.as_str()));
    let audit = store::list_audit_events(&w.db, &solo(), Some(&w.run.id)).unwrap();
    let stored = audit.iter().find(|event| event.event_kind == "evidence_stored").unwrap();
    assert!(!stored.payload_json.contains("ada@"), "the audit names kinds and counts only");
}

#[test]
fn the_same_bytes_are_one_object_and_one_row_per_commit() {
    let w = world();
    let first = w.log(&sha('a'), "same\n");
    let again = w.log(&sha('a'), "same\n");
    assert_eq!(first.id, again.id);
    let other_commit = w.log(&sha('b'), "same\n");
    assert_ne!(first.id, other_commit.id);
    assert_eq!(first.sha256, other_commit.sha256);
    assert_eq!(w.files().len(), 1, "one file for both commits");
    assert_eq!(store::evidence_digests(&w.db, &w.task, &sha('a')).unwrap(), vec![first.sha256.clone()]);
}

#[test]
fn a_tampered_or_moved_file_fails_to_open() {
    let w = world();
    let one = w.log(&sha('a'), "first\n");
    let two = w.log(&sha('a'), "second\n");
    let path_one = w.vault.object_path(&solo().owner_id, &one.sha256);
    let path_two = w.vault.object_path(&solo().owner_id, &two.sha256);

    let mut raw = std::fs::read(&path_one).unwrap();
    let last = raw.len() - 1;
    raw[last] ^= 1;
    std::fs::write(&path_one, &raw).unwrap();
    assert_eq!(w.vault.read(&w.db, &solo(), &one.id, at(11)).unwrap_err().code(), "invalid");

    std::fs::copy(&path_two, &path_one).unwrap();
    assert_eq!(w.vault.read(&w.db, &solo(), &one.id, at(11)).unwrap_err().code(), "invalid", "the digest is bound as associated data");
    assert!(w.vault.read(&w.db, &solo(), &two.id, at(11)).is_ok());

    let again = w.log(&sha('a'), "first\n");
    assert_eq!(again.id, one.id);
    assert!(w.vault.read(&w.db, &solo(), &one.id, at(12)).is_ok(), "storing the bytes again repairs a bad file");
}

#[test]
fn expired_artifacts_answer_expired_and_are_purged() {
    let w = world();
    let old = w.log(&sha('a'), "old\n");
    let shared = w.log(&sha('a'), "shared\n");
    let later = w.put(&sha('b'), FactoryEvidenceKind::Log, "text/plain", b"shared\n", at(10) + Duration::days(20)).unwrap();
    let after = at(10) + Duration::days(31);
    assert_eq!(w.vault.read(&w.db, &solo(), &old.id, after).unwrap_err().code(), "evidence_expired", "even before the purge");

    assert_eq!(w.vault.purge_expired(&w.db, after).unwrap(), 2);
    assert!(store::get_evidence(&w.db, &solo(), &old.id).unwrap().is_none());
    assert!(store::get_evidence(&w.db, &solo(), &shared.id).unwrap().is_none());
    assert_eq!(w.files().len(), 1, "the shared bytes stay for the later row");
    assert_eq!(w.vault.read(&w.db, &solo(), &later.id, after).unwrap().1, b"shared\n");
    let audit = store::list_audit_events(&w.db, &solo(), Some(&w.run.id)).unwrap();
    assert_eq!(audit.iter().filter(|event| event.event_kind == "evidence_purged").count(), 2);
    assert_eq!(w.vault.purge_expired(&w.db, after).unwrap(), 0);
}

#[test]
fn another_owner_cannot_read_an_artifact() {
    let w = world();
    let row = w.log(&sha('a'), "mine\n");
    let theirs = OwnerScope::new("owner-other", None);
    assert_eq!(w.vault.read(&w.db, &theirs, &row.id, at(11)).unwrap_err().code(), "not_found");
    assert!(store::get_evidence(&w.db, &theirs, &row.id).unwrap().is_none());
    assert_eq!(store::list_evidence(&w.db, &theirs, &w.task, &sha('a')).unwrap_err().code(), "not_found");
    assert_eq!(store::list_evidence(&w.db, &solo(), &w.task, &sha('a')).unwrap().len(), 1);
}

#[test]
fn kinds_content_types_and_sizes_are_checked() {
    let w = world();
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    assert!(w.put(&sha('a'), FactoryEvidenceKind::Screenshot, "image/png", &png, at(10)).is_ok());
    assert_eq!(w.put(&sha('a'), FactoryEvidenceKind::Screenshot, "text/html", &png, at(10)).unwrap_err().code(), "invalid");
    assert_eq!(w.put(&sha('a'), FactoryEvidenceKind::Log, "text/html", b"<p>", at(10)).unwrap_err().code(), "invalid");
    let mut tainted = png.clone();
    tainted.extend_from_slice(b"tEXtComment\0ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    assert_eq!(w.put(&sha('a'), FactoryEvidenceKind::Screenshot, "image/png", &tainted, at(10)).unwrap_err().code(), "evidence_unscrubbed");
    let big = vec![b'a'; MAX_ARTIFACT_BYTES + 1];
    assert_eq!(w.put(&sha('a'), FactoryEvidenceKind::Log, "text/plain", &big, at(10)).unwrap_err().code(), "invalid");
    assert_eq!(w.put(&sha('a'), FactoryEvidenceKind::Log, "text/plain", &[0xff], at(10)).unwrap_err().code(), "invalid");
}

#[cfg(unix)]
#[test]
fn the_key_and_objects_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let w = world();
    w.log(&sha('a'), "private\n");
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&w.vault.key_path), 0o600);
    assert_eq!(mode(&w.files()[0]), 0o600);
    assert_eq!(mode(w.files()[0].parent().unwrap()), 0o700);
}

#[test]
fn a_missing_key_does_not_mint_a_new_one_on_read() {
    let w = world();
    let row = w.log(&sha('a'), "kept\n");
    std::fs::remove_file(&w.vault.key_path).unwrap();
    assert!(w.vault.read(&w.db, &solo(), &row.id, at(11)).unwrap_err().to_string().contains("key is missing"));
    assert!(!w.vault.key_path.exists());
}

#[test]
fn migration_130_adds_the_evidence_table_with_checked_enums() {
    let mut db = memory_db();
    let columns: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('factory_evidence')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for column in ["owner_id", "org_id", "run_id", "task_id", "commit_sha", "kind", "sha256", "redactions_json", "remote_state", "expires_at"] {
        assert!(columns.contains(&column.to_owned()), "{column}: {columns:?}");
    }
    let tx = db.transaction().unwrap();
    store::install_p5(&tx).unwrap();
    tx.commit().unwrap();

    let (run, tasks) = building(&db, &[("a", &[])]);
    let insert = |kind: &str, remote: &str| {
        db.execute(
            "INSERT INTO factory_evidence(id, owner_id, org_id, run_id, task_id, commit_sha, kind, name, content_type, sha256, size, redactions_json, remote_state, expires_at, created_at)
             VALUES(?1, 'owner-solo', NULL, ?2, ?3, 'c', ?4, 'n', 'text/plain', ?1, 1, '{}', ?5, 'x', 'x')",
            rusqlite::params![format!("{kind}-{remote}"), run.id, tasks[0].id, kind, remote],
        )
    };
    assert!(insert("log", "local").is_ok());
    assert!(insert("binary", "local").is_err(), "an unknown kind is refused");
    assert!(insert("log", "lost").is_err(), "an unknown remote state is refused");
}
