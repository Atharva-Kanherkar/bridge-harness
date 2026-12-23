//! Auto runs whose agent works with the network closed.
//!
//! The repository installs under the site list the person approved. Then the
//! network closes, and the agent gets two doors, both kept outside the
//! sandbox by the egress proxy: the model and package downloads. Nothing asks
//! the person anything: what stayed out of reach is in [`ClosedRunReport`].

use std::collections::BTreeMap;
use std::time::Duration;

use serde::Serialize;
use zeroize::Zeroizing;

use super::runner::{AutoExecContext, ExecuteAutoRunParams, RunStage};
use crate::factory::agent_gateway::ModelRoute;
use crate::factory::egress::{EgressMode, EgressPolicy};
use crate::factory::egress_proxy::{AgentDoors, EgressProxy, SandboxGrant};
use crate::factory::package_door::{vm_setup_script, PackageDoor};
use crate::factory::sandbox::{ExecSpec, SandboxError};

/// One install command may take this long; the run's own limit still applies.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const SETUP_TIMEOUT: Duration = Duration::from_secs(30);
/// A hostile agent picks the names it asks for, so the report stays short.
const MAX_BLOCKED: usize = 20;
const MAX_HOST_CHARS: usize = 100;

/// How to run with the network closed.
pub struct ClosedRun<'a> {
    /// The list the person approved, used only while installing.
    pub install_network: EgressPolicy,
    /// The repository's own install commands, in order.
    pub install: &'a [String],
    /// Go module hosts the person approved for this repository.
    pub go_hosts: Vec<String>,
    pub model: ModelRoute,
    /// Must listen on this computer's loopback address.
    pub proxy: &'a EgressProxy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedInstall {
    pub command: String,
    /// `None` when it ran out of time.
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockedSite {
    pub host: String,
    pub code: &'static str,
    pub times: u32,
}

/// What the person sees once, when the run is over.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosedRunReport {
    pub failed_installs: Vec<FailedInstall>,
    pub blocked: Vec<BlockedSite>,
    /// Every refusal, also those not in `blocked`.
    pub refused: u64,
}

/// Refuses what a closed run cannot do, before a sandbox exists.
pub(super) fn check(params: &ExecuteAutoRunParams<'_>) -> Result<(), SandboxError> {
    let Some(closed) = &params.closed else { return Ok(()) };
    if params.harness_id != "claude" {
        return Err(SandboxError::invalid(
            "auto.closed_unsupported_harness",
            format!("`{}` cannot work with the network closed yet. Only Claude Code can.", params.harness_id),
        ));
    }
    if !params.secrets.injected.is_empty() {
        return Err(SandboxError::invalid("auto.closed_with_secrets", "A closed run holds its credentials outside the sandbox. Do not inject any."));
    }
    if closed.install_network.mode() != EgressMode::Allowlist {
        return Err(SandboxError::invalid("auto.closed_without_list", "A closed run installs under an approved list of sites."));
    }
    Ok(())
}

/// The one-time password for a run's doors.
pub(super) fn new_pass() -> Zeroizing<String> {
    Zeroizing::new(uuid::Uuid::new_v4().simple().to_string())
}

/// A sandbox's open doors. Dropping it shuts them.
pub(super) struct OpenDoors<'a> {
    proxy: &'a EgressProxy,
    sandbox_id: String,
    failed_installs: Vec<FailedInstall>,
}

impl OpenDoors<'_> {
    pub(super) fn report(&self) -> ClosedRunReport {
        let (denials, refused) = self.proxy.denials(&self.sandbox_id);
        let mut blocked: Vec<BlockedSite> = Vec::new();
        for denial in denials {
            let host: String = denial.host.chars().filter(|c| !c.is_control()).take(MAX_HOST_CHARS).collect();
            if let Some(site) = blocked.iter_mut().find(|site| site.host == host && site.code == denial.code) {
                site.times += 1;
            } else if blocked.len() < MAX_BLOCKED {
                blocked.push(BlockedSite { host, code: denial.code, times: 1 });
            }
        }
        ClosedRunReport { failed_installs: self.failed_installs.clone(), blocked, refused }
    }
}

impl Drop for OpenDoors<'_> {
    fn drop(&mut self) {
        self.proxy.unregister(&self.sandbox_id);
    }
}

/// Installs the repository, closes the network and opens the doors. On an
/// error nothing may run in the sandbox any more.
pub(super) fn close<'a>(
    closed: &ClosedRun<'a>,
    pass: &Zeroizing<String>,
    ctx: &mut AutoExecContext<'_>,
    stage: &dyn Fn(RunStage),
) -> Result<OpenDoors<'a>, SandboxError> {
    let mut failed_installs = Vec::new();
    if !closed.install.is_empty() {
        stage(RunStage::Installing);
    }
    for command in closed.install {
        if ctx.is_cancelled() || ctx.remaining().is_zero() {
            break;
        }
        let out = ctx.run_step(shell("bash", "-lc", command, INSTALL_TIMEOUT))?;
        if out.exit_code != Some(0) {
            failed_installs.push(FailedInstall { command: command.clone(), exit_code: out.exit_code });
        }
    }

    stage(RunStage::Closing);
    let sandbox_id = ctx.handle.id.clone();
    let door = ctx
        .provider
        .close_network(ctx.handle, Some(closed.proxy.addr().port()))?
        .door
        .ok_or_else(|| SandboxError::Runtime("the closed sandbox reported no door".into()))?;
    let packages = PackageDoor::new(closed.go_hosts.clone()).map_err(|error| SandboxError::Runtime(error.to_string()))?;
    let script = vm_setup_script(door, &sandbox_id, pass, packages.authority())
        .ok_or_else(|| SandboxError::Runtime("the sandbox's name cannot be used in its settings".into()))?;
    // The door swaps this pass for the real credential. `vm_setup_script`
    // checked that both parts are plain.
    let script = format!(
        "{script}cat > /etc/profile.d/bridge-model.sh <<'ENV'\nexport ANTHROPIC_BASE_URL='http://{door}/model' CLAUDE_CODE_OAUTH_TOKEN='{sandbox_id}.{}'\nENV\n",
        pass.as_str()
    );
    closed.proxy.register(SandboxGrant {
        sandbox_id: sandbox_id.clone(),
        pass: pass.clone(),
        policy: EgressPolicy::deny_all(),
        git: None,
        doors: Some(AgentDoors { model: Some(closed.model.clone()), packages: Some(packages) }),
    });
    let doors = OpenDoors { proxy: closed.proxy, sandbox_id, failed_installs };
    let set = ctx.provider.exec(ctx.handle, &shell("sh", "-c", &script, SETUP_TIMEOUT))?;
    if set.exit_code != Some(0) {
        return Err(SandboxError::Runtime(format!("could not set up the closed sandbox: {}", set.stderr.trim())));
    }
    ctx.prompt.push_str(&prompt_note(&doors.failed_installs));
    Ok(doors)
}

fn shell(shell: &str, flag: &str, command: &str, timeout: Duration) -> ExecSpec {
    ExecSpec { argv: vec![shell.into(), flag.into(), command.into()], env: BTreeMap::new(), workdir: None, timeout }
}

fn prompt_note(failed: &[FailedInstall]) -> String {
    let mut note = String::from(
        "\nNetwork: closed. You can add packages from npm, PyPI, crates.io and Go modules on known code hosts. \
        Nothing else can be reached, system packages included. When something is out of reach, do not retry or \
        work around it: carry on without it, and name it in your final message.\n",
    );
    if !failed.is_empty() {
        note.push_str("\nThese install commands failed before you started:\n");
        for install in failed {
            let how = install.exit_code.map_or_else(|| "ran out of time".to_string(), |code| format!("exit code {code}"));
            note.push_str(&format!("- `{}` ({how})\n", install.command));
        }
    }
    note
}
