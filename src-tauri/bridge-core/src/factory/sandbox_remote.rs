//! The two sandbox kinds that run somewhere other than this machine's
//! container engine: `vpcRunner` (a runner an organization hosts in its own
//! network, reached through the Factory coordinator, `cloud/src/runners.ts`)
//! and `cloudMicrovm` (a Firecracker or Kata microVM). Both are detected and
//! reported by preflight; neither runs a task yet. Dispatching a task to a
//! runner needs the outbound runner tunnel, and driving a microVM needs its
//! own provider.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::sandbox::{PreflightCheck, PreflightReport, SandboxProviderKind};
use super::sandbox_container::{CliCall, ContainerCli};

/// What a host offers for microVMs, as found by [`probe_host`] or a test.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MicrovmHost {
    /// `/dev/kvm` is there: the kernel can run Firecracker.
    pub kvm: bool,
    pub firecracker: Option<PathBuf>,
    /// The container engine's runtimes, or why they could not be read.
    pub runtimes: Result<Vec<String>, String>,
}

const RUNS_TASKS: &str = "Bridge detects microVMs but does not run Factory tasks in them yet.";

pub fn microvm_preflight(host: &MicrovmHost) -> PreflightReport {
    let kvm = PreflightCheck::new(
        "kvm",
        host.kvm,
        if host.kvm { "/dev/kvm is present." } else { "/dev/kvm is missing. Firecracker needs KVM: Linux on bare metal, or nested virtualization." },
    );
    let firecracker = match &host.firecracker {
        Some(path) => PreflightCheck::new("firecracker", true, format!("firecracker at {}", path.display())),
        None => PreflightCheck::new("firecracker", false, "No firecracker binary on PATH."),
    };
    let kata_runtimes: Vec<&str> = host.runtimes.as_ref().map(|names| names.iter().map(String::as_str).filter(|name| name.contains("kata")).collect()).unwrap_or_default();
    let kata = match &host.runtimes {
        Ok(_) if !kata_runtimes.is_empty() => PreflightCheck::new("kata", true, format!("Kata runtime in the container engine: {}", kata_runtimes.join(", "))),
        Ok(_) => PreflightCheck::new("kata", false, "The container engine has no Kata runtime."),
        Err(reason) => PreflightCheck::new("kata", false, format!("The container engine's runtimes could not be read: {reason}")),
    };
    let engine = if kvm.ok && firecracker.ok {
        Some("firecracker".to_owned())
    } else if kata.ok {
        Some("kata".to_owned())
    } else {
        None
    };
    PreflightReport {
        kind: SandboxProviderKind::CloudMicrovm,
        available: false,
        engine,
        version: None,
        rootless: None,
        vm_isolated: Some(true),
        egress_enforced: false,
        checks: vec![kvm, firecracker, kata, PreflightCheck::new("runs_tasks", false, RUNS_TASKS)],
    }
}

pub fn vpc_runner_preflight() -> PreflightReport {
    PreflightReport {
        kind: SandboxProviderKind::VpcRunner,
        available: false,
        engine: None,
        version: None,
        rootless: None,
        vm_isolated: None,
        egress_enforced: false,
        checks: vec![PreflightCheck::new(
            "runner_tunnel",
            false,
            "Sending a task to your organization's runners needs the runner tunnel, which is not built yet. Runners can register and take jobs from Bridge Cloud already.",
        )],
    }
}

/// The runtime names in `docker info --format '{{json .Runtimes}}'` (an
/// object keyed by name), sorted.
pub fn parse_runtimes(json: &[u8]) -> Result<Vec<String>, String> {
    let value: serde_json::Value = serde_json::from_slice(json).map_err(|_| "the engine's answer was not JSON".to_owned())?;
    let object = value.as_object().ok_or_else(|| "the engine listed no runtimes".to_owned())?;
    let mut names: Vec<String> = object.keys().cloned().collect();
    names.sort();
    Ok(names)
}

pub fn container_runtimes(cli: &dyn ContainerCli) -> Result<Vec<String>, String> {
    let call = CliCall { args: vec!["info".into(), "--format".into(), "{{json .Runtimes}}".into()], stdin: None, timeout: Duration::from_secs(10), max_output: 64 * 1024 };
    match cli.run(call) {
        Ok(output) if output.success() => parse_runtimes(&output.stdout),
        Ok(output) if output.timed_out => Err("the engine did not answer in 10 seconds".into()),
        Ok(output) => Err(output.stderr_text()),
        Err(error) => Err(error.to_string()),
    }
}

fn on_path(binary: &str, path: Option<std::ffi::OsString>) -> Option<PathBuf> {
    std::env::split_paths(&path?).map(|dir| dir.join(binary)).find(|candidate| candidate.is_file())
}

/// This host: `/dev/kvm`, `firecracker` on `PATH`, and the container
/// engine's runtimes when there is one.
pub fn probe_host(cli: Option<&dyn ContainerCli>) -> MicrovmHost {
    MicrovmHost {
        kvm: Path::new("/dev/kvm").exists(),
        firecracker: on_path("firecracker", std::env::var_os("PATH")),
        runtimes: cli.map_or_else(|| Err("no container engine found".into()), container_runtimes),
    }
}

#[cfg(test)]
#[path = "sandbox_remote_tests.rs"]
mod tests;
