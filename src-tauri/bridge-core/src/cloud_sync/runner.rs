//! A Factory runner's calls to Bridge Cloud's coordinator
//! (`cloud/src/runners.ts`). A runner is not a signed-in person: it
//! registers once with a token an org admin minted, then authenticates every
//! call with its own secret. Every call is outbound, like a Buildkite agent's
//! or a GitHub Actions self-hosted runner's, so a runner inside a VPC needs
//! no inbound hole.
//!
//! A refusal (the coordinator's stable code, such as `lease_lost` or
//! `credential_policy_violation`) is kept apart from a failure worth trying
//! again (unreachable, busy or down).

use std::time::Duration;

use serde::{Deserialize, Serialize};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RunnerCallError {
    /// Refused for good: the status and the coordinator's stable code.
    #[error("Bridge Cloud refused the runner ({status} {code}).")]
    Refused { status: u16, code: String },
    /// Unreachable, busy or down: worth another try later.
    #[error("{0}")]
    Retry(String),
}

impl RunnerCallError {
    pub fn is_lease_lost(&self) -> bool {
        matches!(self, Self::Refused { code, .. } if code == "lease_lost")
    }
}

/// What a runner declares when it registers.
#[derive(Debug, Clone, Serialize)]
pub struct Registration {
    pub token: String,
    pub name: String,
    pub labels: Vec<String>,
    /// `container`, `vpcRunner`, `cloudMicrovm`.
    pub providers: Vec<String>,
    /// `api_key`, `cloud_provider`, `subscription`.
    pub credential_sources: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct RunnerInfo {
    pub id: String,
    pub name: String,
    pub labels: Vec<String>,
    pub providers: Vec<String>,
    pub credential_sources: Vec<String>,
    pub online: bool,
}

/// The runner's id and secret. The secret is never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct RunnerCredential {
    pub runner_id: String,
    secret: String,
}

impl std::fmt::Debug for RunnerCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RunnerCredential").field("runner_id", &self.runner_id).finish_non_exhaustive()
    }
}

impl RunnerCredential {
    /// From the `brn1.<runner id>.<secret>` the coordinator answered once.
    pub fn parse(secret: &str) -> Option<Self> {
        let mut parts = secret.splitn(3, '.');
        let (Some("brn1"), Some(runner_id), Some(rest)) = (parts.next(), parts.next(), parts.next()) else { return None };
        let shaped = rest.len() == 43 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        (is_id(runner_id, "rnr_") && shaped).then(|| Self { runner_id: runner_id.to_owned(), secret: secret.to_owned() })
    }

    /// The whole credential, to store where the runner keeps its secrets.
    pub fn expose(&self) -> &str {
        &self.secret
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct JobSpec {
    pub commands: Vec<String>,
    /// The whole job's budget, shared by its commands.
    pub timeout_seconds: u64,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub base_sha: Option<String>,
    #[serde(default)]
    pub image: Option<String>,
}

/// A job this runner holds, and the epoch every renew and completion carries.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Lease {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub attempt: u32,
    pub sandbox: String,
    #[serde(default)]
    pub labels: Vec<String>,
    pub spec: JobSpec,
    pub epoch: u64,
    #[serde(default)]
    pub lease_expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CommandOutput {
    pub command: String,
    pub exit_code: i32,
    pub output: String,
}

/// How a job ended: a command's exit code (zero or not), or a failure to run
/// it at all.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum Completion {
    Completed { epoch: u64, exit_code: i32, outputs: Vec<CommandOutput>, sandbox_digest: Option<String> },
    Failed { epoch: u64, error: String, outputs: Vec<CommandOutput>, sandbox_digest: Option<String> },
}

/// The coordinator as the job loop sees it. Tests substitute a fake.
pub trait Coordinator: Send + Sync {
    fn heartbeat(&self) -> Result<(), RunnerCallError>;
    fn claim(&self) -> Result<Option<Lease>, RunnerCallError>;
    fn renew(&self, job_id: &str, epoch: u64) -> Result<(), RunnerCallError>;
    fn complete(&self, job_id: &str, completion: &Completion) -> Result<(), RunnerCallError>;
}

pub struct RunnerClient {
    http: reqwest::blocking::Client,
    base: String,
    credential: RunnerCredential,
}

fn http() -> Result<reqwest::blocking::Client, RunnerCallError> {
    reqwest::blocking::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(CALL_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| RunnerCallError::Retry("The HTTP client could not start.".into()))
}

fn is_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|hex| hex.len() == 32 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// The answer, or the refusal's stable code (never its detail).
fn answer(response: Result<reqwest::blocking::Response, reqwest::Error>) -> Result<serde_json::Value, RunnerCallError> {
    let response = response.map_err(|_| RunnerCallError::Retry("Bridge Cloud could not be reached.".into()))?;
    let status = response.status().as_u16();
    if status == 429 || status >= 500 {
        return Err(RunnerCallError::Retry(format!("Bridge Cloud answered {status}.")));
    }
    let body = response.json::<serde_json::Value>().ok();
    if (200..300).contains(&status) {
        return body.ok_or_else(|| RunnerCallError::Retry("Bridge Cloud's answer could not be read.".into()));
    }
    let code = body
        .as_ref()
        .and_then(|body| body.get("error")?.as_str())
        .filter(|code| code.len() <= 64 && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
        .unwrap_or_default()
        .to_owned();
    Err(RunnerCallError::Refused { status, code })
}

fn decode<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> Result<T, RunnerCallError> {
    serde_json::from_value(value).map_err(|_| RunnerCallError::Retry("Bridge Cloud's answer was not what a runner expects.".into()))
}

impl RunnerClient {
    /// Trade a registration token for this runner's id and secret.
    pub fn register(base: &str, registration: &Registration) -> Result<(RunnerInfo, RunnerCredential), RunnerCallError> {
        #[derive(Deserialize)]
        struct Registered {
            runner: RunnerInfo,
            secret: String,
        }
        let base = base.trim_end_matches('/');
        let registered: Registered = decode(answer(http()?.post(format!("{base}/v1/factory/runners/register")).json(registration).send())?)?;
        let credential = RunnerCredential::parse(&registered.secret)
            .filter(|credential| credential.runner_id == registered.runner.id)
            .ok_or_else(|| RunnerCallError::Retry("Bridge Cloud answered a runner secret this build cannot read.".into()))?;
        Ok((registered.runner, credential))
    }

    pub fn new(base: &str, credential: RunnerCredential) -> Result<Self, RunnerCallError> {
        Ok(Self { http: http()?, base: base.trim_end_matches('/').to_owned(), credential })
    }

    fn post(&self, path: &str, body: Option<&serde_json::Value>) -> Result<serde_json::Value, RunnerCallError> {
        let url = format!("{}/v1/factory/runners/{}{path}", self.base, self.credential.runner_id);
        let mut request = self.http.post(url).bearer_auth(&self.credential.secret);
        if let Some(body) = body {
            request = request.json(body);
        }
        answer(request.send())
    }

    fn job_path(job_id: &str, verb: &str) -> Result<String, RunnerCallError> {
        if is_id(job_id, "job_") {
            Ok(format!("/jobs/{job_id}/{verb}"))
        } else {
            Err(RunnerCallError::Refused { status: 400, code: "malformed_job_id".into() })
        }
    }
}

impl Coordinator for RunnerClient {
    fn heartbeat(&self) -> Result<(), RunnerCallError> {
        self.post("/heartbeat", None).map(drop)
    }

    fn claim(&self) -> Result<Option<Lease>, RunnerCallError> {
        #[derive(Deserialize)]
        struct Claimed {
            job: Option<Lease>,
        }
        Ok(decode::<Claimed>(self.post("/claim", None)?)?.job)
    }

    fn renew(&self, job_id: &str, epoch: u64) -> Result<(), RunnerCallError> {
        self.post(&Self::job_path(job_id, "renew")?, Some(&serde_json::json!({ "epoch": epoch }))).map(drop)
    }

    fn complete(&self, job_id: &str, completion: &Completion) -> Result<(), RunnerCallError> {
        let body = serde_json::to_value(completion).map_err(|error| RunnerCallError::Retry(error.to_string()))?;
        self.post(&Self::job_path(job_id, "complete")?, Some(&body)).map(drop)
    }
}
