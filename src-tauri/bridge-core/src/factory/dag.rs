//! A run's task graph: which tasks may start, on which branch, in which lane.
//!
//! Pure: [`plan`] reads the run's tasks and the lane caps and says what to
//! promote, cancel and dispatch. The store applies a plan in one transaction
//! (`store::schedule`), so a plan is never half applied.
//!
//! A task is ready when every task it depends on merged, or when all but one
//! merged and that one has a verified head in the same repository. Then it
//! stacks: it starts from the parent's branch and its pull request targets
//! it, instead of waiting for a person to merge the parent.

use std::collections::BTreeSet;

use bridge_protocol::messages::{FactoryIntegrationState, FactoryTask};

use super::machine::TaskState;

/// Task branches live under this prefix, which the git gateway enforces.
pub const TASK_BRANCH_PREFIX: &str = "factory/";
const MAX_BRANCH_CHARS: usize = 200;

/// Whether `task` may start, given the run's `tasks`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Readiness {
    /// It may start, stacked on this parent's branch when one is named.
    Ready { stacked_on: Option<String> },
    /// These dependencies have not merged (or are not stackable yet).
    Wait { open: Vec<String> },
    /// A dependency was cancelled, so this task can never start.
    Cancel { cancelled: String },
}

/// Whether a task's head passed verification and is stable enough to stack
/// on: its pull request is open, its head is the verified one, it has a
/// branch, and no rebase is waiting on it.
pub fn has_verified_head(task: &FactoryTask) -> bool {
    task.state == TaskState::PrOpen
        && task.branch.is_some()
        && task.head_sha.is_some()
        && task.head_sha == task.verified_sha
        && task.integration_state == FactoryIntegrationState::None
}

/// Whether `task` may start now. Dependencies are named by key; a key with no
/// task is treated as open (the Blueprint parser refuses those).
pub fn readiness(task: &FactoryTask, tasks: &[FactoryTask]) -> Readiness {
    let find = |key: &str| tasks.iter().find(|other| other.key == key);
    let mut open = Vec::new();
    for key in &task.depends_on {
        match find(key) {
            Some(dependency) if dependency.state == TaskState::Cancelled => {
                return Readiness::Cancel { cancelled: key.clone() };
            }
            Some(dependency) if dependency.state == TaskState::Merged => {}
            _ => open.push(key.clone()),
        }
    }
    match open.as_slice() {
        [] => Readiness::Ready { stacked_on: None },
        [only] => match find(only) {
            // Two repositories cannot share a branch: a cross-repo parent
            // must merge first.
            Some(parent) if has_verified_head(parent) && parent.repo_id == task.repo_id => {
                Readiness::Ready { stacked_on: Some(parent.key.clone()) }
            }
            _ => Readiness::Wait { open },
        },
        _ => Readiness::Wait { open },
    }
}

/// A cap on tasks holding lanes across runs, with how many hold one now
/// (this run's included).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScopeCap {
    pub cap: u32,
    pub active: u32,
}

impl ScopeCap {
    fn free(self) -> u32 {
        self.cap.saturating_sub(self.active)
    }
}

/// The lane caps a run's dispatch is bounded by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LaneCaps {
    /// The run's effective policy `maxParallelTasks`.
    pub run: u32,
    pub org: Option<ScopeCap>,
    pub project: Option<ScopeCap>,
}

/// A task that holds a lane: it is building or being verified.
pub fn holds_lane(state: TaskState) -> bool {
    matches!(state, TaskState::Running | TaskState::Verifying)
}

/// One task to start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dispatch {
    pub task_id: String,
    pub key: String,
    /// `lane-N`, the smallest number no active task of the run holds.
    pub lane: String,
    /// `factory/<runId>/<key>`, or the branch an earlier attempt used.
    pub branch: String,
    /// The branch to start from: the parent's when stacked, else the run's
    /// base branch.
    pub start_from: String,
    /// The branch the task's pull request targets (the same).
    pub pr_base: String,
    pub stacked_on: Option<String>,
}

/// What one scheduling pass does, each list in Blueprint order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// Pending tasks that became ready: `(task id, stacked on)`.
    pub promote: Vec<(String, Option<String>)>,
    /// Pending or ready tasks with a cancelled dependency: `(task id, that
    /// dependency's key)`. Cascades: a task whose dependency is cancelled in
    /// this same plan is cancelled too.
    pub cancel: Vec<(String, String)>,
    pub dispatch: Vec<Dispatch>,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.promote.is_empty() && self.cancel.is_empty() && self.dispatch.is_empty()
    }
}

/// The branch a task gets on its first dispatch.
pub fn task_branch(run_id: &str, key: &str) -> String {
    format!("{TASK_BRANCH_PREFIX}{run_id}/{key}")
}

fn lane_name(number: usize) -> String {
    format!("lane-{number}")
}

/// Plan one scheduling pass for a run whose tasks are `tasks`, in Blueprint
/// order. Deterministic: the same tasks and caps give the same plan.
pub fn plan(run_id: &str, base_branch: &str, tasks: &[FactoryTask], caps: &LaneCaps) -> Plan {
    let mut working: Vec<FactoryTask> = tasks.to_vec();
    let mut result = Plan::default();

    // Cancel to a fixpoint, so a chain under a cancelled task goes at once.
    loop {
        let mut changed = false;
        for index in 0..working.len() {
            if !matches!(working[index].state, TaskState::Pending | TaskState::Ready) {
                continue;
            }
            if let Readiness::Cancel { cancelled } = readiness(&working[index], &working) {
                working[index].state = TaskState::Cancelled;
                result.cancel.push((working[index].id.clone(), cancelled));
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    for index in 0..working.len() {
        if working[index].state != TaskState::Pending {
            continue;
        }
        if let Readiness::Ready { stacked_on } = readiness(&working[index], &working) {
            working[index].state = TaskState::Ready;
            result.promote.push((working[index].id.clone(), stacked_on));
        }
    }

    let active = working.iter().filter(|task| holds_lane(task.state)).count();
    let run_free = caps.run.saturating_sub(u32::try_from(active).unwrap_or(u32::MAX));
    let mut free = [Some(run_free), caps.org.map(ScopeCap::free), caps.project.map(ScopeCap::free)]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(0);
    let mut lanes: BTreeSet<String> =
        working.iter().filter(|task| holds_lane(task.state)).filter_map(|task| task.lane_id.clone()).collect();

    for index in 0..working.len() {
        if free == 0 {
            break;
        }
        let task = &working[index];
        if task.state != TaskState::Ready {
            continue;
        }
        // A ready task is checked again: its parent may have lost its
        // verified head since it was promoted.
        let Readiness::Ready { stacked_on } = readiness(task, &working) else { continue };
        let parent_branch = stacked_on.as_deref().and_then(|key| working.iter().find(|other| other.key == key)).and_then(|parent| parent.branch.clone());
        let start_from = parent_branch.unwrap_or_else(|| base_branch.to_owned());
        let lane = (1..).map(lane_name).find(|lane| !lanes.contains(lane)).unwrap_or_default();
        lanes.insert(lane.clone());
        result.dispatch.push(Dispatch {
            task_id: task.id.clone(),
            key: task.key.clone(),
            lane,
            branch: task.branch.clone().unwrap_or_else(|| task_branch(run_id, &task.key)),
            pr_base: start_from.clone(),
            start_from,
            stacked_on,
        });
        working[index].state = TaskState::Running;
        free -= 1;
    }
    result
}

/// A branch name a run may target: what git accepts for a branch, ASCII, at
/// most 200 characters, and not a task branch.
pub fn is_valid_base_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= MAX_BRANCH_CHARS
        && branch.is_ascii()
        && !branch.starts_with(TASK_BRANCH_PREFIX)
        && !branch.starts_with('-')
        && !branch.starts_with('/')
        && !branch.ends_with('/')
        && !branch.ends_with('.')
        && !branch.ends_with(".lock")
        && !branch.contains("..")
        && !branch.contains("@{")
        && !branch.contains("//")
        && branch != "@"
        && !branch.bytes().any(|b| b.is_ascii_control() || b == b' ' || b"~^:?*[\\".contains(&b))
        && !branch.split('/').any(|part| part.starts_with('.') || part.ends_with(".lock"))
}

#[cfg(test)]
#[path = "dag_tests.rs"]
pub(crate) mod tests;
