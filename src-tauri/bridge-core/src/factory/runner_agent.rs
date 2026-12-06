//! A runner's job loop: one pass claims a job from the coordinator, prepares
//! a sandbox with the runner's provider, runs the job's commands, tears the
//! sandbox down and completes the job with the runner id and sandbox
//! digest. While commands run, a second thread renews the lease; once it is
//! lost the job is abandoned, since another runner holds it now. The shape
//! follows Buildkite's agent (accept, heartbeat, finish) over Bridge's own
//! [`SandboxProvider`] contract, so the same scrubbing and egress rules apply
//! to a runner's sandbox as to a desktop's.
//!
//! A command that exits non-zero completes the job with that exit code; a
//! sandbox that cannot be prepared, or a command that cannot be run at all,
//! fails it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::egress::EgressPolicy;
use super::git_tokens::{RepoSlug, TaskBranch};
use super::sandbox::{ExecSpec, SandboxHandle, SandboxProvider, ScopedSecretGrant, TaskSpec};
use crate::cloud_sync::runner::{CommandOutput, Completion, Coordinator, Lease, RunnerCallError};

/// The coordinator's limit on one command's recorded output, in UTF-16 units.
pub const MAX_OUTPUT_UNITS: usize = 65_536;
/// The exit code a command that ran out of the job's time budget reports, as
/// coreutils `timeout` does.
pub const TIMED_OUT_EXIT: i32 = 124;

/// What one pass did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Pass {
    /// Nothing was waiting.
    Idle,
    Completed { job_id: String, exit_code: i32 },
    Failed { job_id: String, error: String },
    /// Another runner holds the job now; nothing was reported.
    LeaseLost { job_id: String },
}

pub struct RunnerAgent<'a> {
    pub runner_id: String,
    pub org_id: Option<String>,
    pub coordinator: &'a dyn Coordinator,
    pub provider: &'a dyn SandboxProvider,
    /// What the runner's sandboxes may reach: the runner operator's call.
    pub egress: EgressPolicy,
    /// How often the lease is renewed while commands run; well under the
    /// coordinator's 60-second lease.
    pub renew_every: Duration,
}

/// Keeps a lease alive from a second thread until stopped.
struct Renewer {
    stopped: Mutex<bool>,
    wake: Condvar,
    lost: AtomicBool,
}

impl Renewer {
    fn new() -> Self {
        Self { stopped: Mutex::new(false), wake: Condvar::new(), lost: AtomicBool::new(false) }
    }

    fn run(&self, coordinator: &dyn Coordinator, lease: &Lease, every: Duration) {
        let mut stopped = self.stopped.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            let (guard, _timeout) = self.wake.wait_timeout_while(stopped, every, |stopped| !*stopped).unwrap_or_else(PoisonError::into_inner);
            stopped = guard;
            if *stopped {
                return;
            }
            drop(stopped);
            // A refused renew other than a lost lease, or a busy coordinator,
            // is tried again; the lease outlives a few misses.
            if coordinator.renew(&lease.id, lease.epoch).is_err_and(|error| error.is_lease_lost()) {
                self.lost.store(true, Ordering::SeqCst);
                return;
            }
            stopped = self.stopped.lock().unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn stop(&self) {
        *self.stopped.lock().unwrap_or_else(PoisonError::into_inner) = true;
        self.wake.notify_all();
    }

    fn lost(&self) -> bool {
        self.lost.load(Ordering::SeqCst)
    }
}

struct StopOnDrop<'a>(&'a Renewer);

impl Drop for StopOnDrop<'_> {
    fn drop(&mut self) {
        self.0.stop();
    }
}

/// How the commands went.
enum Ran {
    /// Every command ran; the last exit code, zero unless one failed.
    Exited(i32),
    /// A command could not be run at all.
    Broken(String),
}

impl RunnerAgent<'_> {
    /// One pass: claim, run, report. An error is the coordinator's, from the
    /// claim or the completion.
    pub fn run_once(&self) -> Result<Pass, RunnerCallError> {
        let Some(lease) = self.coordinator.claim()? else { return Ok(Pass::Idle) };
        let task = match self.task_spec(&lease) {
            Ok(task) => task,
            Err(error) => return self.finish(&lease, Completion::Failed { epoch: lease.epoch, error, outputs: Vec::new(), sandbox_digest: None }),
        };
        let handle = match self.provider.prepare(&task, &self.egress, &ScopedSecretGrant::default()) {
            Ok(handle) => handle,
            Err(error) => {
                let error = format!("The sandbox could not be prepared: {error}");
                return self.finish(&lease, Completion::Failed { epoch: lease.epoch, error, outputs: Vec::new(), sandbox_digest: None });
            }
        };
        let renewer = Renewer::new();
        let (ran, outputs) = std::thread::scope(|scope| {
            scope.spawn(|| renewer.run(self.coordinator, &lease, self.renew_every));
            // Stopped even if a command panics, so the scope can join.
            let _stop = StopOnDrop(&renewer);
            self.run_commands(&lease, &handle, &renewer)
        });
        // Teardown failures are the provider's to log; the job's result stands.
        let _teardown = self.provider.teardown(&handle);
        if renewer.lost() {
            return Ok(Pass::LeaseLost { job_id: lease.id });
        }
        let sandbox_digest = handle.sandbox_digest.clone().filter(|digest| is_sha256_digest(digest));
        let completion = match ran {
            Ran::Exited(exit_code) => Completion::Completed { epoch: lease.epoch, exit_code, outputs, sandbox_digest },
            Ran::Broken(error) => Completion::Failed { epoch: lease.epoch, error, outputs, sandbox_digest },
        };
        self.finish(&lease, completion)
    }

    fn finish(&self, lease: &Lease, completion: Completion) -> Result<Pass, RunnerCallError> {
        let pass = match &completion {
            Completion::Completed { exit_code, .. } => Pass::Completed { job_id: lease.id.clone(), exit_code: *exit_code },
            Completion::Failed { error, .. } => Pass::Failed { job_id: lease.id.clone(), error: error.clone() },
        };
        match self.coordinator.complete(&lease.id, &completion) {
            Ok(()) => Ok(pass),
            Err(error) if error.is_lease_lost() => Ok(Pass::LeaseLost { job_id: lease.id.clone() }),
            Err(error) => Err(error),
        }
    }

    fn task_spec(&self, lease: &Lease) -> Result<TaskSpec, String> {
        let kind = self.provider.kind();
        if lease.sandbox != kind.as_str() {
            return Err(format!("This runner offers the {} sandbox, not {}.", kind.as_str(), lease.sandbox));
        }
        let repo = lease.spec.repo.as_deref().ok_or("The job names no repository.")?;
        let repo = RepoSlug::parse(repo).map_err(|error| error.to_string())?;
        let branch = TaskBranch::new(&task_branch(&lease.task_id, lease.attempt)).map_err(|error| error.to_string())?;
        Ok(TaskSpec {
            owner_id: format!("runner:{}", self.runner_id),
            org_id: self.org_id.clone(),
            run_id: lease.run_id.clone(),
            task_id: lease.task_id.clone(),
            repo,
            base_ref: lease.spec.base_sha.clone().unwrap_or_else(|| "HEAD".into()),
            branch,
            snapshot: None,
            local_repo: None,
            read_only: false,
        })
    }

    /// The commands in order, each with what is left of the job's time,
    /// stopping at the first that fails or once the lease is lost.
    fn run_commands(&self, lease: &Lease, handle: &SandboxHandle, renewer: &Renewer) -> (Ran, Vec<CommandOutput>) {
        let deadline = Instant::now() + Duration::from_secs(lease.spec.timeout_seconds);
        let mut outputs = Vec::new();
        for command in &lease.spec.commands {
            if renewer.lost() {
                break;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                outputs.push(CommandOutput { command: command.clone(), exit_code: TIMED_OUT_EXIT, output: "The job ran out of time before this command.".into() });
                return (Ran::Exited(TIMED_OUT_EXIT), outputs);
            }
            let spec = ExecSpec { argv: vec!["sh".into(), "-c".into(), command.clone()], timeout: left, ..ExecSpec::default() };
            let output = match self.provider.exec(handle, &spec) {
                Ok(output) => output,
                Err(error) => return (Ran::Broken(format!("`{command}` could not be run: {error}")), outputs),
            };
            let exit_code = if output.timed_out { TIMED_OUT_EXIT } else { output.exit_code.unwrap_or(-1) };
            let mut text = format!("{}{}", output.stdout, output.stderr);
            if output.timed_out {
                text.push_str("\n[timed out]");
            }
            outputs.push(CommandOutput { command: command.clone(), exit_code, output: clip_utf16(&text, MAX_OUTPUT_UNITS) });
            if exit_code != 0 {
                return (Ran::Exited(exit_code), outputs);
            }
        }
        (Ran::Exited(0), outputs)
    }
}

/// `factory/runner/<task>-<attempt>`, with anything a ref name refuses made a dash.
fn task_branch(task_id: &str, attempt: u32) -> String {
    let safe: String = task_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    format!("factory/runner/{safe}-{attempt}")
}

fn is_sha256_digest(digest: &str) -> bool {
    digest.strip_prefix("sha256:").is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// The longest prefix of `text` at most `max` UTF-16 units long, which is
/// how the coordinator (JavaScript) counts.
fn clip_utf16(text: &str, max: usize) -> String {
    let mut units = 0;
    for (index, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return text[..index].to_owned();
        }
    }
    text.to_owned()
}

#[cfg(test)]
#[path = "runner_agent_tests.rs"]
mod tests;
