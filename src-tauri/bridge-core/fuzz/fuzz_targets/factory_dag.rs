//! The Factory scheduler's planner on raw bytes: an arbitrary task graph
//! (with missing dependencies), arbitrary states, heads, repositories and
//! lanes, under arbitrary run, organization and project caps. Whatever the
//! graph, a plan is deterministic; it cancels only waiting tasks with a
//! cancelled dependency; it promotes only pending tasks; it never dispatches
//! more than every cap leaves free, or into a lane already held, or a task
//! whose dependencies are not merged or stackable; and a stacked task starts
//! from its verified parent's branch in the same repository.
#![no_main]

use std::collections::HashSet;

use bridge_core::factory::dag::{has_verified_head, holds_lane, plan, readiness, task_branch, LaneCaps, Readiness, ScopeCap};
use bridge_core::factory::machine::TaskState;
use bridge_protocol::messages::{FactoryIntegrationState, FactoryRiskClass, FactoryTask};
use libfuzzer_sys::fuzz_target;

const RUN: &str = "run-1";
const BASE: &str = "main";

fn task(index: usize, bytes: &[u8; 6]) -> FactoryTask {
    let [state, deps, head, repo, lane, extra] = *bytes;
    let key = format!("t{index}");
    let state = TaskState::ALL[usize::from(state) % TaskState::ALL.len()];
    // Dependencies on earlier tasks only, so the graph is a DAG, plus now
    // and then a key no task has.
    let mut depends_on: Vec<String> = (0..index).filter(|earlier| deps & (1 << (earlier % 8)) != 0).map(|earlier| format!("t{earlier}")).collect();
    if extra & 0x80 != 0 {
        depends_on.push("ghost".into());
    }
    let has_branch = head & 1 != 0 || holds_lane(state);
    let branch = has_branch.then(|| if extra & 0x40 != 0 { format!("factory/{RUN}/{key}-retry") } else { task_branch(RUN, &key) });
    let head_sha = (head & 2 != 0).then(|| format!("{key}-head"));
    let verified_sha = match head & 12 {
        0 => None,
        4 => head_sha.clone(),
        _ => Some(format!("{key}-old")),
    };
    let integration_state = match head >> 4 & 3 {
        0 | 1 => FactoryIntegrationState::None,
        2 => FactoryIntegrationState::Pending,
        _ => FactoryIntegrationState::Conflict,
    };
    let lane_id = (holds_lane(state) && lane & 1 != 0).then(|| format!("lane-{}", lane >> 1 & 7));
    FactoryTask {
        id: format!("id-{index}"),
        run_id: RUN.into(),
        repo_id: (repo & 1 != 0).then(|| "acme/api".to_owned()),
        key,
        title: "T".into(),
        risk_class: FactoryRiskClass::Low,
        depends_on,
        lane_id,
        stack_base_branch: None,
        branch,
        state,
        attempt: 0,
        max_attempts: 3,
        builder_chat_id: None,
        sandbox_id: None,
        head_sha,
        pr_number: None,
        pr_url: None,
        stacked_on: None,
        pr_base_branch: None,
        base_sha: None,
        verified_sha,
        integration_state,
        integration_attempts: 0,
        spent_microusd: 0,
        spent_input_tokens: 0,
        spent_output_tokens: 0,
        updated_at: "t".into(),
    }
}

fn cap(byte: u8, active: u8) -> Option<ScopeCap> {
    (byte & 0x80 != 0).then(|| ScopeCap { cap: u32::from(byte & 7), active: u32::from(active & 15) })
}

fuzz_target!(|data: &[u8]| {
    let Some((head, rest)) = data.split_first_chunk::<5>() else { return };
    let caps = LaneCaps { run: u32::from(head[0] % 9), org: cap(head[1], head[3]), project: cap(head[2], head[4]) };
    let tasks: Vec<FactoryTask> = rest.chunks_exact(6).take(10).enumerate().map(|(index, bytes)| task(index, bytes.try_into().unwrap())).collect();
    let result = plan(RUN, BASE, &tasks, &caps);
    assert_eq!(result, plan(RUN, BASE, &tasks, &caps), "deterministic");

    let find = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
    let cancelled: HashSet<&str> = result.cancel.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(cancelled.len(), result.cancel.len(), "each task cancelled once");
    for (id, dependency) in &result.cancel {
        let task = find(id);
        assert!(matches!(task.state, TaskState::Pending | TaskState::Ready), "only waiting tasks are cancelled");
        assert!(task.depends_on.contains(dependency));
        let gone = tasks.iter().find(|other| &other.key == dependency).unwrap();
        assert!(gone.state == TaskState::Cancelled || cancelled.contains(gone.id.as_str()), "cancelled for a cancelled dependency");
    }

    let promoted: HashSet<&str> = result.promote.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(promoted.len(), result.promote.len());
    for (id, _) in &result.promote {
        assert_eq!(find(id).state, TaskState::Pending, "only pending tasks are promoted");
        assert!(!cancelled.contains(id.as_str()));
    }

    // The tasks as the plan leaves them.
    let mut after = tasks.clone();
    for task in &mut after {
        if cancelled.contains(task.id.as_str()) {
            task.state = TaskState::Cancelled;
        } else if promoted.contains(task.id.as_str()) {
            task.state = TaskState::Ready;
        }
    }

    let active = tasks.iter().filter(|task| holds_lane(task.state)).count() as u32;
    let mut free = caps.run.saturating_sub(active);
    for scope in [caps.org, caps.project].into_iter().flatten() {
        free = free.min(scope.cap.saturating_sub(scope.active));
    }
    assert!(result.dispatch.len() as u32 <= free, "within every cap");
    let held: HashSet<String> = tasks.iter().filter(|task| holds_lane(task.state)).filter_map(|task| task.lane_id.clone()).collect();
    let mut lanes = HashSet::new();
    let mut dispatched = HashSet::new();
    for dispatch in &result.dispatch {
        assert!(dispatched.insert(dispatch.task_id.as_str()), "each task dispatched once");
        assert!(dispatch.lane.starts_with("lane-") && !held.contains(&dispatch.lane) && lanes.insert(dispatch.lane.clone()), "a free lane each");
        let task = after.iter().find(|task| task.id == dispatch.task_id).unwrap();
        assert_eq!(task.state, TaskState::Ready, "only ready tasks start");
        assert_eq!(dispatch.branch, task.branch.clone().unwrap_or_else(|| task_branch(RUN, &task.key)));
        assert_eq!(dispatch.pr_base, dispatch.start_from);
        match readiness(task, &after) {
            Readiness::Ready { stacked_on } => assert_eq!(stacked_on, dispatch.stacked_on),
            other => panic!("dispatched while {other:?}"),
        }
        match &dispatch.stacked_on {
            Some(parent_key) => {
                let parent = after.iter().find(|other| &other.key == parent_key).unwrap();
                assert!(has_verified_head(parent) && parent.repo_id == task.repo_id, "stacked only on a verified parent in the same repository");
                assert_eq!(Some(&dispatch.start_from), parent.branch.as_ref());
            }
            None => assert_eq!(dispatch.start_from, BASE),
        }
    }
});
