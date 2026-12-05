use super::*;

const COMMIT: &str = "1111111111111111111111111111111111111111";

fn predicate(commit: &str) -> Predicate {
    Predicate {
        schema_version: SCHEMA_VERSION,
        org_id: None,
        owner_id: "person:me".into(),
        run_id: "run-1".into(),
        task_id: "task-1".into(),
        repo: "acme/shop".into(),
        base_sha: "2".repeat(40),
        commit_sha: commit.into(),
        blueprint_sha256: Some("a".repeat(64)),
        factory_config_sha256: None,
        policy_hash: "b".repeat(64),
        runner_id: None,
        sandbox_digest: None,
        checks: vec![AttestedCheck {
            dimension: "deterministicGates".into(),
            name: "unit".into(),
            kind: "deterministic".into(),
            status: "passed".into(),
            digest: "c".repeat(64),
            model_family: None,
        }],
        holdout_digest: Some("d".repeat(64)),
        evidence_digests: vec![],
        signals: vec![],
        created_at: "2026-12-06T00:00:00Z".into(),
    }
}

fn key(seed: u8) -> AttestationKey {
    AttestationKey::from_bytes(&[seed; 32])
}

#[test]
fn pae_matches_the_dsse_spec_example() {
    assert_eq!(pae("http://example.com/HelloWorld", b"hello world"), b"DSSEv1 29 http://example.com/HelloWorld 11 hello world".to_vec());
}

#[test]
fn a_signed_statement_verifies_and_names_its_commit() {
    let signing = key(7);
    let signed = sign(&Statement::new(predicate(COMMIT)), &signing).unwrap();
    assert_eq!(signed.key_id, signing.key_id());
    assert_eq!(payload_digest(&signed.envelope_json), Some(signed.payload_sha256.clone()));
    let statement = verify(&signed.envelope_json, &signing.verifying_key(), COMMIT).unwrap();
    assert_eq!(statement.subject[0].digest["gitCommit"], COMMIT);
    assert_eq!(statement.subject[0].name, "git+https://github.com/acme/shop");
    assert_eq!(statement.predicate, predicate(COMMIT));
    // Same statement, same bytes, same signature (Ed25519 is deterministic).
    assert_eq!(sign(&Statement::new(predicate(COMMIT)), &signing).unwrap(), signed);
}

fn envelope(signed: &Signed) -> Envelope {
    serde_json::from_str(&signed.envelope_json).unwrap()
}

#[test]
fn any_tampering_fails() {
    let signing = key(7);
    let signed = sign(&Statement::new(predicate(COMMIT)), &signing).unwrap();
    let verifying = signing.verifying_key();

    // A changed payload byte.
    let mut changed = envelope(&signed);
    let mut payload = BASE64.decode(&changed.payload).unwrap();
    let at = payload.iter().position(|byte| *byte == b'u').unwrap();
    payload[at] = b'v';
    changed.payload = BASE64.encode(&payload);
    let error = verify(&serde_json::to_string(&changed).unwrap(), &verifying, COMMIT).unwrap_err();
    assert!(error.contains("does not match"), "{error}");

    // A changed signature byte.
    let mut changed = envelope(&signed);
    let mut sig = BASE64.decode(&changed.signatures[0].sig).unwrap();
    sig[0] ^= 1;
    changed.signatures[0].sig = BASE64.encode(&sig);
    assert!(verify(&serde_json::to_string(&changed).unwrap(), &verifying, COMMIT).is_err());

    // Another key.
    let error = verify(&signed.envelope_json, &key(8).verifying_key(), COMMIT).unwrap_err();
    assert!(error.contains("No signature"), "{error}");

    // Another key claiming this key's id.
    let forged = sign(&Statement::new(predicate(COMMIT)), &key(8)).unwrap();
    let mut changed = envelope(&forged);
    changed.signatures[0].keyid = signing.key_id();
    assert!(verify(&serde_json::to_string(&changed).unwrap(), &verifying, COMMIT).is_err());

    // A wrong payload type.
    let mut changed = envelope(&signed);
    changed.payload_type = "application/json".into();
    assert!(verify(&serde_json::to_string(&changed).unwrap(), &verifying, COMMIT).unwrap_err().contains("payload type"));

    // Another commit.
    let other = "3".repeat(40);
    assert!(verify(&signed.envelope_json, &verifying, &other).unwrap_err().contains("does not attest"));
}

#[test]
fn a_statement_whose_subject_and_predicate_disagree_is_refused() {
    let signing = key(7);
    let mut statement = Statement::new(predicate(COMMIT));
    statement.predicate.commit_sha = "4".repeat(40);
    let signed = sign(&statement, &signing).unwrap();
    assert!(verify(&signed.envelope_json, &signing.verifying_key(), COMMIT).is_err());
}

#[test]
fn the_key_file_is_private_and_reused() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(KEY_FILE);
    let first = AttestationKey::load_or_create(&path).unwrap();
    let again = AttestationKey::load_or_create(&path).unwrap();
    assert_eq!(first.key_id(), again.key_id());
    assert_eq!(std::fs::read(&path).unwrap().len(), 32);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    std::fs::write(&path, b"short").unwrap();
    assert!(AttestationKey::load_or_create(&path).is_err());
}
