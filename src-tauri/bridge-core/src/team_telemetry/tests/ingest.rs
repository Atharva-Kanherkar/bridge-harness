use std::collections::{BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::cloud_sync::Config;

const BUDGET: &str = "GET /v1/me/telemetry/budget";

#[derive(Debug, Clone)]
pub(super) enum Reply {
    Refuse(u16, &'static str),
    StoreThenFail,
    Slow(Duration),
    Busy(Option<u64>),
}

#[derive(Default)]
pub(super) struct State {
    pub replies: VecDeque<Reply>,
    pub batches: Vec<Value>,
    pub stored: BTreeSet<String>,
    pub arrived: Vec<String>,
    pub hold: Option<Duration>,
    pub me_level: Option<u8>,
    pub budget: Option<Value>,
}

pub(super) struct FakeIngest {
    pub config: Config,
    pub state: Arc<Mutex<State>>,
    server: Arc<tiny_http::Server>,
}

impl Drop for FakeIngest {
    fn drop(&mut self) {
        self.server.unblock();
    }
}

impl FakeIngest {
    pub fn start() -> Self {
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
        let serving = server.clone();
        let port = server.server_addr().to_ip().unwrap().port();
        let state = Arc::new(Mutex::new(State::default()));
        let shared = state.clone();
        std::thread::spawn(move || {
            for mut request in serving.incoming_requests() {
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).ok();
                let line = format!("{} {}", request.method().as_str(), request.url());
                let (status, answer, hold, retry_after) = {
                    let mut state = shared.lock().unwrap();
                    state.arrived.push(line.clone());
                    let mut hold = state.hold;
                    let mut retry_after = None;
                    if line == "POST /v1/telemetry:ingest" {
                        match state.replies.front() {
                            Some(Reply::Slow(wait)) => hold = Some(*wait),
                            Some(Reply::Busy(after)) => retry_after = Some(*after),
                            _ => {}
                        }
                    }
                    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                    let (status, answer) = match (line.as_str(), state.me_level) {
                        ("POST /v1/telemetry:ingest", _) => answer(&mut state, parsed),
                        ("GET /v1/me", Some(level)) => (200, me(level)),
                        ("GET /v1/me/telemetry/budget", _) if state.budget.is_some() => (200, state.budget.clone().unwrap_or_default()),
                        _ => (404, json!({ "error": "not_found" })),
                    };
                    (status, answer, hold, retry_after)
                };
                std::thread::spawn(move || {
                    if let Some(hold) = hold {
                        std::thread::sleep(hold);
                    }
                    let mut response = tiny_http::Response::from_string(answer.to_string())
                        .with_status_code(status)
                        .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap());
                    if let Some(Some(seconds)) = retry_after {
                        response = response.with_header(format!("Retry-After: {seconds}").parse::<tiny_http::Header>().unwrap());
                    }
                    request.respond(response).ok();
                });
            }
        });
        Self { config: Config::parse(&format!("http://127.0.0.1:{port}")).unwrap(), state, server }
    }

    pub fn reply_next(&self, reply: Reply) {
        self.state.lock().unwrap().replies.push_back(reply);
    }

    pub fn events(&self) -> Vec<Value> {
        self.state
            .lock()
            .unwrap()
            .batches
            .iter()
            .flat_map(|batch| batch["events"].as_array().cloned().unwrap_or_default())
            .collect()
    }

    pub fn requests(&self) -> usize {
        self.state.lock().unwrap().arrived.iter().filter(|line| *line != BUDGET).count()
    }

    pub fn budget(&self, body: Value) {
        self.state.lock().unwrap().budget = Some(body);
    }

    pub fn budget_reads(&self) -> usize {
        self.state.lock().unwrap().arrived.iter().filter(|line| *line == BUDGET).count()
    }

    pub fn me(&self, level: u8) {
        self.state.lock().unwrap().me_level = Some(level);
    }

    pub fn uploads(&self) -> usize {
        self.state.lock().unwrap().arrived.iter().filter(|line| *line == "POST /v1/telemetry:ingest").count()
    }

    pub fn policy_reads(&self) -> usize {
        self.state.lock().unwrap().arrived.iter().filter(|line| *line == "GET /v1/me").count()
    }
}

fn me(level: u8) -> Value {
    json!({
        "person": { "id": super::PERSON, "managed_org_id": super::ORG },
        "owners": [
            { "id": "own_acme", "kind": "org", "name": "Acme", "org_id": super::ORG, "role": "member",
              "policy": { "telemetry_level": level, "telemetry_scope": { "repositories": null } },
              "telemetry": { "level": level, "repositories": null } },
            { "id": "own_ada", "kind": "person", "name": "Personal", "org_id": null, "role": "member" },
        ],
        "devices": [],
    })
}

fn answer(state: &mut State, body: Value) -> (u16, Value) {
    let reply = state.replies.pop_front();
    if let Some(Reply::Refuse(status, code)) = reply {
        return (status, json!({ "error": code }));
    }
    if let Some(Reply::Busy(_)) = reply {
        return (503, json!({ "error": "telemetry_busy" }));
    }
    let long_texts = body["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|event| event["text"].as_str().is_some_and(|text| text.len() > 2048))
        .count();
    if long_texts > 64 {
        return (400, json!({ "error": "bad_request" }));
    }
    state.batches.push(body.clone());
    let mut accepted = 0;
    let mut duplicates = 0;
    for event in body["events"].as_array().into_iter().flatten() {
        let id = event["event_id"].as_str().unwrap_or_default().to_owned();
        if state.stored.insert(id) {
            accepted += 1;
        } else {
            duplicates += 1;
        }
    }
    match reply {
        Some(Reply::StoreThenFail) => (503, json!({ "error": "unavailable" })),
        _ => (202, json!({ "accepted": accepted, "duplicates": duplicates, "dropped_fields": 0 })),
    }
}
