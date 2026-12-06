//! The runner client against a stand-in coordinator that answers what
//! `cloud/src/runners.ts` would and records every request.

use crate::cloud_sync::runner::{CommandOutput, Completion, Coordinator, Registration, RunnerCallError, RunnerClient, RunnerCredential};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const RUNNER: &str = "rnr_0123456789abcdef0123456789abcdef";
const JOB: &str = "job_fedcba9876543210fedcba9876543210";

fn secret() -> String {
    format!("brn1.{RUNNER}.{}", "s".repeat(43))
}

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Value,
}

/// Answers each request with the next `(status, body)`, recording it.
struct Coordinatorish {
    base: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

fn serve(answers: Vec<(u16, Value)>) -> Coordinatorish {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for (status, body) in answers {
            let Ok(mut request) = server.recv() else { return };
            let mut text = String::new();
            let _read = request.as_reader().read_to_string(&mut text);
            let authorization = request.headers().iter().find(|header| header.field.equiv("authorization")).map(|header| header.value.to_string());
            log.lock().unwrap().push(Seen {
                method: request.method().to_string(),
                path: request.url().to_owned(),
                authorization,
                body: serde_json::from_str(&text).unwrap_or(Value::Null),
            });
            let response = tiny_http::Response::from_string(body.to_string())
                .with_status_code(status)
                .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap());
            let _sent = request.respond(response);
        }
    });
    Coordinatorish { base, seen }
}

fn client(base: &str) -> RunnerClient {
    RunnerClient::new(base, RunnerCredential::parse(&secret()).unwrap()).unwrap()
}

fn lease() -> Value {
    json!({
        "id": JOB, "run_id": "run-1", "task_id": "task-1", "attempt": 1, "sandbox": "vpcRunner", "labels": ["linux"],
        "spec": { "commands": ["npm ci", "npm test"], "timeout_seconds": 600, "repo": "acme/web" },
        "epoch": 3, "lease_expires_at": "2026-12-06T09:00:00.000Z"
    })
}

#[test]
fn registering_trades_the_token_for_an_id_and_a_secret_and_sends_no_credential() {
    let cloud = serve(vec![(
        201,
        json!({ "runner": { "id": RUNNER, "name": "vpc-1", "labels": ["linux"], "providers": ["vpcRunner"], "credential_sources": ["api_key"], "online": true }, "secret": secret() }),
    )]);
    let registration = Registration {
        token: format!("brt1.{}", "t".repeat(43)),
        name: "vpc-1".into(),
        labels: vec!["linux".into()],
        providers: vec!["vpcRunner".into()],
        credential_sources: vec!["api_key".into()],
    };
    let (runner, credential) = RunnerClient::register(&format!("{}/", cloud.base), &registration).unwrap();
    assert_eq!(runner.id, RUNNER);
    assert_eq!(credential.runner_id, RUNNER);
    assert_eq!(credential.expose(), secret());
    assert!(!format!("{credential:?}").contains(&"s".repeat(43)), "the secret never prints");
    let seen = cloud.seen.lock().unwrap();
    assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("POST", "/v1/factory/runners/register"));
    assert_eq!(seen[0].authorization, None);
    assert_eq!(seen[0].body["credential_sources"], json!(["api_key"]));
}

#[test]
fn a_registration_refused_by_policy_is_a_refusal_not_a_retry() {
    let cloud = serve(vec![(403, json!({ "error": "credential_policy_violation", "detail": "no subscriptions" }))]);
    let registration = Registration { token: "brt1.x".into(), name: "r".into(), labels: vec![], providers: vec!["container".into()], credential_sources: vec!["subscription".into()] };
    let refused = RunnerClient::register(&cloud.base, &registration).unwrap_err();
    assert_eq!(refused, RunnerCallError::Refused { status: 403, code: "credential_policy_violation".into() });
}

#[test]
fn claim_renew_and_complete_carry_the_secret_and_the_epoch() {
    let cloud = serve(vec![(200, json!({ "job": lease() })), (200, json!({ "job": null })), (200, json!({ "epoch": 3 })), (200, json!({ "job": {} }))]);
    let runner = client(&cloud.base);
    let claimed = runner.claim().unwrap().unwrap();
    assert_eq!((claimed.id.as_str(), claimed.epoch, claimed.spec.commands.len()), (JOB, 3, 2));
    assert_eq!(claimed.spec.repo.as_deref(), Some("acme/web"));
    assert_eq!(runner.claim().unwrap(), None);
    runner.renew(JOB, 3).unwrap();
    let completion = Completion::Completed {
        epoch: 3,
        exit_code: 0,
        outputs: vec![CommandOutput { command: "npm test".into(), exit_code: 0, output: "ok".into() }],
        sandbox_digest: Some(format!("sha256:{}", "a".repeat(64))),
    };
    runner.complete(JOB, &completion).unwrap();

    let seen = cloud.seen.lock().unwrap();
    let paths: Vec<_> = seen.iter().map(|seen| seen.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            format!("/v1/factory/runners/{RUNNER}/claim"),
            format!("/v1/factory/runners/{RUNNER}/claim"),
            format!("/v1/factory/runners/{RUNNER}/jobs/{JOB}/renew"),
            format!("/v1/factory/runners/{RUNNER}/jobs/{JOB}/complete"),
        ]
    );
    assert!(seen.iter().all(|seen| seen.authorization.as_deref() == Some(format!("Bearer {}", secret()).as_str())));
    assert_eq!(seen[2].body, json!({ "epoch": 3 }));
    assert_eq!(seen[3].body["status"], "completed");
    assert_eq!(seen[3].body["exit_code"], 0);
    assert!(seen[3].body.get("error").is_none());

    let failed = Completion::Failed { epoch: 4, error: "no image".into(), outputs: vec![], sandbox_digest: None };
    let wire = serde_json::to_value(&failed).unwrap();
    assert_eq!(wire, json!({ "status": "failed", "epoch": 4, "error": "no image", "outputs": [], "sandbox_digest": null }));
}

#[test]
fn a_lost_lease_is_a_refusal_and_a_busy_coordinator_is_a_retry() {
    let cloud = serve(vec![(409, json!({ "error": "lease_lost" })), (503, json!({ "error": "unavailable" })), (429, json!({})), (401, json!({ "error": "unauthorized" }))]);
    let runner = client(&cloud.base);
    let lost = runner.renew(JOB, 1).unwrap_err();
    assert!(lost.is_lease_lost());
    assert!(matches!(runner.claim().unwrap_err(), RunnerCallError::Retry(message) if message.contains("503")));
    assert!(matches!(runner.heartbeat().unwrap_err(), RunnerCallError::Retry(_)));
    assert_eq!(runner.claim().unwrap_err(), RunnerCallError::Refused { status: 401, code: "unauthorized".into() });
}

#[test]
fn an_unreachable_coordinator_is_a_retry_and_a_bad_job_id_is_never_sent() {
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    let runner = client(&base);
    assert!(matches!(runner.claim().unwrap_err(), RunnerCallError::Retry(_)));
    let refused = runner.renew("../../orgs", 1).unwrap_err();
    assert_eq!(refused, RunnerCallError::Refused { status: 400, code: "malformed_job_id".into() });
}

#[test]
fn only_a_well_formed_secret_is_a_credential() {
    assert!(RunnerCredential::parse(&secret()).is_some());
    for bad in ["", "brn1.rnr_x.secret", &format!("brn2.{RUNNER}.{}", "s".repeat(43)), &format!("brn1.{RUNNER}.{}", "s".repeat(42)), &format!("brn1.{RUNNER}.{}/", "s".repeat(42))] {
        assert!(RunnerCredential::parse(bad).is_none(), "{bad}");
    }
}
