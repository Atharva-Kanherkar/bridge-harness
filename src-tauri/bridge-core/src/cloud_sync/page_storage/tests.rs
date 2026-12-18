//! Block storage calls against a scripted Bridge Cloud: the paths and bodies
//! `cloud/src/page-storage.ts` reads, and its refusals in protocol terms.

use std::collections::VecDeque;

use super::super::client::CallError;
use super::*;
use crate::notes::service::tests::service;
use crate::notes::service::{CreatePage, PERSON};

#[derive(Default)]
struct FakeCloud {
    calls: Vec<(Method, String, Option<Value>)>,
    answers: VecDeque<(u16, Value)>,
}

impl FakeCloud {
    fn answering(answers: impl IntoIterator<Item = (u16, Value)>) -> Self {
        Self { calls: Vec::new(), answers: answers.into_iter().collect() }
    }
}

impl CommentCloud for FakeCloud {
    fn call(&mut self, method: Method, path: &str, body: Option<&Value>) -> std::result::Result<(u16, Value), CallError> {
        self.calls.push((method, path.to_owned(), body.cloned()));
        Ok(self.answers.pop_front().unwrap_or((500, json!({"error": "unscripted"}))))
    }
}

fn get_params(key: &str) -> wire::GetArtifactStorageParams {
    wire::GetArtifactStorageParams { page_id: "pg_1".into(), block_id: "calc".into(), scope: wire::BlockStorageScope::Personal, key: key.into() }
}

fn set_params(if_rev: Option<u64>) -> wire::SetArtifactStorageParams {
    wire::SetArtifactStorageParams { page_id: "pg_1".into(), block_id: "calc".into(), scope: wire::BlockStorageScope::Shared, key: "count".into(), value: "3".into(), if_rev }
}

#[test]
fn each_method_calls_the_page_storage_route() {
    let mut cloud = FakeCloud::answering([
        (200, json!({"value": "1", "rev": 2})),
        (200, json!({"rev": 3})),
        (200, json!({"rev": 1})),
        (200, json!({"deleted": true})),
        (200, json!({"items": [{"key": "a", "value": "x", "rev": 1}], "cursor": "a"})),
        (200, json!({"items": [], "cursor": null})),
    ]);
    assert_eq!(get_with(&mut cloud, &get_params("a b/é")).unwrap(), wire::ArtifactStorageValue { value: Some("1".into()), rev: 2 });
    assert_eq!(set_with(&mut cloud, &set_params(Some(2))).unwrap().rev, 3);
    assert_eq!(set_with(&mut cloud, &set_params(None)).unwrap().rev, 1);
    let deleted = delete_with(
        &mut cloud,
        &wire::DeleteArtifactStorageParams { page_id: "pg_1".into(), block_id: "calc".into(), scope: wire::BlockStorageScope::Personal, key: "k".into(), if_rev: Some(0) },
    )
    .unwrap();
    assert!(deleted.deleted);
    let listed = list_with(
        &mut cloud,
        &wire::ListArtifactStorageParams { page_id: "pg_1".into(), block_id: "calc".into(), scope: wire::BlockStorageScope::Shared, prefix: Some("a".into()), cursor: Some("0".into()), limit: Some(10) },
    )
    .unwrap();
    assert_eq!((listed.items.len(), listed.cursor.as_deref()), (1, Some("a")));
    list_with(&mut cloud, &wire::ListArtifactStorageParams { page_id: "pg_1".into(), block_id: "calc".into(), scope: wire::BlockStorageScope::Personal, prefix: Some(String::new()), cursor: None, limit: None }).unwrap();
    let calls: Vec<(String, String, Option<Value>)> = cloud.calls.into_iter().map(|(method, path, body)| (method.to_string(), path, body)).collect();
    assert_eq!(
        calls,
        vec![
            ("GET".into(), "/v1/pages/pg_1/storage?block_id=calc&scope=personal&key=a%20b%2F%C3%A9".into(), None),
            ("PUT".into(), "/v1/pages/pg_1/storage".into(), Some(json!({"block_id": "calc", "scope": "shared", "key": "count", "value": "3", "if_rev": 2}))),
            ("PUT".into(), "/v1/pages/pg_1/storage".into(), Some(json!({"block_id": "calc", "scope": "shared", "key": "count", "value": "3"}))),
            ("DELETE".into(), "/v1/pages/pg_1/storage?block_id=calc&scope=personal&key=k&if_rev=0".into(), None),
            ("GET".into(), "/v1/pages/pg_1/storage?block_id=calc&scope=shared&prefix=a&cursor=0&limit=10".into(), None),
            ("GET".into(), "/v1/pages/pg_1/storage?block_id=calc&scope=personal".into(), None),
        ]
    );
}

#[test]
fn an_absent_key_reads_as_null_and_zero() {
    let mut cloud = FakeCloud::answering([(200, json!({"value": null, "rev": 0}))]);
    assert_eq!(get_with(&mut cloud, &get_params("k")).unwrap(), wire::ArtifactStorageValue { value: None, rev: 0 });
}

#[test]
fn refusals_keep_their_typed_detail() {
    let mut cloud = FakeCloud::answering([
        (409, json!({"error": "storage_conflict", "current_rev": 5, "current_value": "9"})),
        (409, json!({"error": "storage_conflict", "current_rev": 0, "current_value": null})),
        (413, json!({"error": "quota_exceeded", "resource": "storage_keys", "limit": 5000, "used": 5000})),
        (413, json!({"error": "quota_exceeded", "resource": "storage_bytes", "limit": 20, "used": 19})),
        (413, json!({"error": "quota_exceeded", "resource": "personal_bytes", "limit": 524288, "used": 524000})),
        (403, json!({"error": "storage_write_refused"})),
        (404, json!({"error": "not_found"})),
    ]);
    let conflict = set_with(&mut cloud, &set_params(Some(4))).unwrap_err();
    assert_eq!(bridge_protocol::ErrorCode::from(&conflict).code(), 3101);
    assert_eq!(serde_json::to_value(conflict.detail()).unwrap(), json!({"kind": "storage_conflict", "currentRev": 5, "currentValue": "9"}));
    let gone = set_with(&mut cloud, &set_params(Some(4))).unwrap_err();
    assert_eq!(serde_json::to_value(gone.detail()).unwrap(), json!({"kind": "storage_conflict", "currentRev": 0, "currentValue": null}));
    for resource in ["storage_keys", "storage_bytes", "personal_bytes"] {
        let quota = set_with(&mut cloud, &set_params(None)).unwrap_err();
        assert_eq!(bridge_protocol::ErrorCode::from(&quota).code(), 3102);
        assert_eq!(serde_json::to_value(quota.detail()).unwrap()["resource"], json!(resource));
    }
    let refused = set_with(&mut cloud, &set_params(None)).unwrap_err();
    assert_eq!(serde_json::to_value(refused.detail()).unwrap(), json!({"kind": "policy_refused", "reason": "storage_write_refused"}));
    assert!(refused.to_string().contains("comment on this page"), "{refused}");
    let missing = get_with(&mut cloud, &get_params("k")).unwrap_err();
    assert!(missing.detail().is_none());
    assert!(missing.to_string().contains("not shared with you"));
}

#[test]
fn a_bad_block_or_page_id_never_reaches_the_cloud() {
    let mut cloud = FakeCloud::default();
    for block in ["", "a.b", "a/b", &"x".repeat(65)] {
        let params = wire::GetArtifactStorageParams { block_id: block.into(), ..get_params("k") };
        assert!(get_with(&mut cloud, &params).is_err(), "{block}");
    }
    let params = wire::GetArtifactStorageParams { page_id: "../pg".into(), ..get_params("k") };
    assert!(get_with(&mut cloud, &params).is_err());
    assert!(cloud.calls.is_empty());
}

#[test]
fn the_snapshot_is_the_blocks_or_none_when_too_large() {
    let state = snapshot_answer(&json!({"too_large": false, "blocks": {"calc": {"count": "3"}}})).unwrap().unwrap();
    assert_eq!(state["calc"]["count"], "3");
    assert!(snapshot_answer(&json!({"too_large": true, "bytes": 3_000_000})).unwrap().is_none());
    assert!(snapshot_answer(&json!({"too_large": false, "blocks": {"calc": {"count": 3}}})).is_err(), "values are text");
    assert_eq!(snapshot_path("pg_1").unwrap(), "/v1/pages/pg_1/storage/snapshot");
    assert!(snapshot_path("../x").is_err());
}

#[test]
fn a_page_that_is_not_synced_keeps_no_block_state() {
    let (_dir, notes) = service();
    let page = notes.create(CreatePage { title: Some("Local".into()), ..Default::default() }, PERSON).unwrap().id;
    let error = synced(&notes, &page).unwrap_err();
    assert!(matches!(error, ArtifactError::PageNotSynced));
    assert_eq!(bridge_protocol::ErrorCode::from(&error).code(), 3100);
    assert!(error.to_string().contains("synced with Bridge Cloud"));
    assert!(synced(&notes, "pg_someone_elses").is_ok(), "a page this Mac does not hold is the room's to refuse");
}
