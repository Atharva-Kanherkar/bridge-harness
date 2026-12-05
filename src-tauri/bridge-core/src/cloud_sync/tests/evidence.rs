//! Factory evidence against the fake cloud: an upload by digest from a
//! device registered on the way, a link to the cloud this install talks to,
//! nothing sent when Bridge Cloud is not in use, and refusals kept apart
//! from failures worth retrying.

use super::*;
use crate::cloud_sync::evidence::{self, Link, Upload};
use bridge_protocol::messages::{FactoryEvidence, FactoryEvidenceKind, FactoryEvidenceRemote};

const BYTES: &[u8] = b"$ sh tests/sum_test.sh\nexit: 0\n";

fn artifact() -> FactoryEvidence {
    FactoryEvidence {
        id: "ev_1".into(),
        run_id: "run_1".into(),
        task_id: "task_1".into(),
        commit_sha: "a".repeat(40),
        kind: FactoryEvidenceKind::Log,
        name: "gate-unit.log".into(),
        content_type: "text/plain".into(),
        sha256: crate::factory::canonical::sha256_hex(BYTES),
        size: BYTES.len() as u64,
        redactions: BTreeMap::new(),
        remote: FactoryEvidenceRemote::Pending,
        expires_at: "2027-01-01T00:00:00.000Z".into(),
        created_at: "2026-12-06T00:00:00.000Z".into(),
    }
}

#[test]
fn an_upload_registers_the_device_once_and_the_link_points_at_the_same_cloud() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let install = Install::new(Some("ana"), "tok_ana");
    let owner = owner_of("ana");
    let up = evidence::upload_with(&install.core, Some(&cloud.config), true, &install.auth, &owner, &artifact(), BYTES).unwrap();
    assert_eq!(up, Upload::Uploaded);
    assert_eq!(cloud.requests_matching("PUT /v1/owners/"), 2, "refused as unregistered, then accepted");
    assert_eq!(cloud.requests_matching("GET /v1/me"), 1);
    let stored = cloud.with(|state| state.evidence.get(&(owner.clone(), artifact().sha256)).cloned()).unwrap();
    assert_eq!(stored, ("text/plain".to_owned(), "log".to_owned(), BYTES.to_vec()));

    let Some(Link::Url { url, expires_at }) = evidence::link_with(&install.core, Some(&cloud.config), true, &install.auth, &owner, &artifact().sha256).unwrap() else {
        panic!("no link")
    };
    assert!(url.starts_with(&format!("{}/v1/evidence/{owner}/", cloud.config.base_url)), "{url}");
    assert!(!expires_at.is_empty());

    let missing = evidence::link_with(&install.core, Some(&cloud.config), true, &install.auth, &owner, &"f".repeat(64)).unwrap();
    assert!(matches!(missing, Some(Link::Refused(refusal)) if refusal.status == 404));
}

#[test]
fn nothing_is_sent_without_an_address_or_a_signed_in_person() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let install = Install::new(Some("ana"), "tok_ana");
    let owner = owner_of("ana");
    assert_eq!(evidence::upload_with(&install.core, None, true, &install.auth, &owner, &artifact(), BYTES).unwrap(), Upload::KeptLocal);
    assert_eq!(evidence::link_with(&install.core, None, true, &install.auth, &owner, &artifact().sha256).unwrap(), None);
    install.sign_out();
    assert_eq!(evidence::upload_with(&install.core, Some(&cloud.config), true, &install.auth, &owner, &artifact(), BYTES).unwrap(), Upload::KeptLocal);
    assert_eq!(cloud.request_count(), 0);
}

#[test]
fn another_owner_is_refused_for_good_and_a_cloud_failure_is_retried() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let install = Install::new(Some("ana"), "tok_ana");
    let theirs = evidence::upload_with(&install.core, Some(&cloud.config), true, &install.auth, "own_someone_else", &artifact(), BYTES).unwrap();
    assert_eq!(theirs, Upload::Refused("not_found".into()));

    let mut wrong = artifact();
    wrong.sha256 = "0".repeat(64);
    let mismatch = evidence::upload_with(&install.core, Some(&cloud.config), true, &install.auth, &owner_of("ana"), &wrong, BYTES).unwrap();
    assert_eq!(mismatch, Upload::Refused("digest_mismatch".into()));

    cloud.with(|state| state.fail_with = Some(503));
    let down = evidence::upload_with(&install.core, Some(&cloud.config), true, &install.auth, &owner_of("ana"), &artifact(), BYTES);
    assert!(down.is_err(), "{down:?}");
}
