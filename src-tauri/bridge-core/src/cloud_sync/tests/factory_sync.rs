//! Factory card sync against the fake cloud: a post from a device
//! registered on the way, the cloud's answer handed back, nothing sent when
//! Bridge Cloud is not in use, and refusals kept apart from failures worth
//! retrying.

use super::*;
use crate::cloud_sync::factory_sync::{self, Synced};

fn body() -> Value {
    json!({
        "runs": [{ "id": "run_1", "title": "Checkout", "stage": "build", "overlay": "running", "spent_cents": 120 }],
        "decisions": [],
    })
}

#[test]
fn a_sync_registers_the_device_once_and_hands_back_the_answer() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let answer = json!({
        "resolutions": [{ "id": "dec_1", "answer": "approve", "answered_by": "person:bo", "answered_at": "2026-12-06T09:00:00.000Z" }],
        "cards": [],
    });
    cloud.with(|state| state.factory_answer = Some(answer.clone()));
    let install = Install::new(Some("ana"), "tok_ana");
    let owner = owner_of("ana");
    let synced = factory_sync::sync_with(&install.core, Some(&cloud.config), true, &install.auth, &owner, &body()).unwrap();
    assert_eq!(synced, Synced::Answered(answer));
    assert_eq!(cloud.requests_matching("POST /v1/owners/"), 2, "refused as unregistered, then accepted");
    assert_eq!(cloud.requests_matching("GET /v1/me"), 1);
    let posted = cloud.with(|state| state.factory_syncs.clone());
    assert_eq!(posted, vec![(owner, body())]);
}

#[test]
fn nothing_is_sent_without_an_address_or_a_signed_in_person() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let install = Install::new(Some("ana"), "tok_ana");
    let owner = owner_of("ana");
    assert_eq!(factory_sync::sync_with(&install.core, None, true, &install.auth, &owner, &body()).unwrap(), Synced::KeptLocal);
    install.sign_out();
    assert_eq!(factory_sync::sync_with(&install.core, Some(&cloud.config), true, &install.auth, &owner, &body()).unwrap(), Synced::KeptLocal);
    assert_eq!(cloud.request_count(), 0);
}

#[test]
fn another_owner_is_refused_for_good_and_a_cloud_failure_is_retried() {
    let cloud = cloud_with(&[("ana", "tok_ana")]);
    let install = Install::new(Some("ana"), "tok_ana");
    let theirs = factory_sync::sync_with(&install.core, Some(&cloud.config), true, &install.auth, "own_someone_else", &body()).unwrap();
    assert_eq!(theirs, Synced::Refused("not_found".into()));
    cloud.with(|state| state.fail_with = Some(503));
    let down = factory_sync::sync_with(&install.core, Some(&cloud.config), true, &install.auth, &owner_of("ana"), &body());
    assert!(down.is_err(), "{down:?}");
}
