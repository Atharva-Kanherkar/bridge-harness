//! Calls to the projects server, with the fake cloud standing in for it.

use super::*;
use crate::cloud_sync::projects::call;
use bridge_protocol::messages as wire;

fn mac(cloud: &FakeCloud, person: Option<&str>) -> Install {
    let mac = Install::new(person, "tok_a");
    mac.core.sync.set_access(crate::cloud_sync::CloudAccess { config: Some(cloud.config.clone()), auth: Arc::new(FakeAuth::with("tok_a")), account_available: true });
    mac
}

fn post(path: &str) -> wire::CallCloudProjectsParams {
    wire::CallCloudProjectsParams { verb: wire::CloudProjectsVerb::Post, path: path.into(), body: Some(json!({ "values": { "A_KEY": "not-a-real-key" } })) }
}

#[test]
fn a_call_goes_out_signed_in_and_a_refusal_comes_back_whole() {
    let cloud = cloud_with(&[("ana", "tok_a")]);
    let mac = mac(&cloud, Some("ana"));
    let answer = call(&mac.core, &post("/v1/projects/0a1b/keys")).unwrap();
    assert_eq!((answer.status, answer.body), (404, json!({ "error": "not_found" })));
    let sent = cloud.with(|state| state.credentials.last().cloned()).unwrap();
    assert_eq!(sent.0.as_deref(), Some("tok_a"));
    assert!(sent.2.ends_with("/v1/projects/0a1b/keys"), "{}", sent.2);
}

#[test]
fn signed_out_nothing_is_sent() {
    let cloud = cloud_with(&[("ana", "tok_a")]);
    let mac = mac(&cloud, None);
    let refused = call(&mac.core, &post("/v1/projects/0a1b/keys")).unwrap_err().to_string();
    assert!(refused.contains("Sign in to Bridge"), "{refused}");
    assert!(!refused.contains("not-a-real-key"));
    assert!(cloud.with(|state| state.requests.is_empty()));
}
