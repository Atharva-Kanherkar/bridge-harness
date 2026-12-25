//! The warm slot against a reference model under random draft sessions
//! (`testing/perf-prewarm-claude-launch.md`, "Fuzz target").
//!
//! The real [`ChatPrewarm`], with the fake Claude adapter and its process
//! table, runs a random sequence of draft events: prewarm and touch, cancel
//! (own id or another), send (create, then start, on the draft's settings or
//! others), create without start, spawn failure, process death, TTL ticks,
//! a Claude settings change or sign-out, an owner's connection closing, and
//! the kill switch at boot. A reference model of a few lines (one optional
//! warm `(id, settings, pinned)` and the reservations) runs beside it, and
//! after every step:
//!
//! - the slot holds what the model holds, and its ledger files are exactly
//!   the live warm process;
//! - at most one warm process is live, beside at most one that it replaced
//!   and that is ending;
//! - a start adopts if and only if the model says the warm process has the
//!   chat's id and equal settings, and an adopted process was warmed with
//!   exactly the start's request (no stale adoption);
//! - every spawned process ends at most once, stopped or adopted, never both;
//! - with the kill switch off, nothing spawns;
//! - a reserved id becomes a chat id at most once, and only when outstanding.
//!
//! `BRIDGE_PREWARM_MODEL_CASES` runs more cases than the default.

use super::fake::*;
use crate::chat_prewarm::*;
use proptest::prelude::*;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

/// The settings a draft may hold: three launches that differ.
fn settings(index: usize) -> Draft {
    match index {
        0 => direct(),
        1 => direct().with("effort", json!({"value": "low"})),
        _ => direct().with("access", json!("full")),
    }
}

const OWNERS: [&str; 2] = ["connection-a", "connection-b"];
/// TTL ticks: none of them falls within seconds of the 30 s pin or the 3
/// minute idle deadline, so the few seconds a case takes cannot blur them.
const TICKS: [u64; 6] = [0, 20, 60, 120, 200, 300];

#[derive(Debug, Clone)]
enum Op {
    Prewarm { draft: usize, settings: usize, owner: usize },
    Cancel { draft: usize },
    CancelUnknown,
    Send { draft: usize, settings: usize },
    CreateOnly { draft: usize, settings: usize },
    Tick { seconds: u64 },
    Died,
    FailNextSpawn,
    SettingsChanged,
    OwnerClosed { owner: usize },
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        6 => (0usize..2, 0usize..3, 0usize..2).prop_map(|(draft, settings, owner)| Op::Prewarm { draft, settings, owner }),
        2 => (0usize..2).prop_map(|draft| Op::Cancel { draft }),
        1 => Just(Op::CancelUnknown),
        3 => (0usize..2, 0usize..3).prop_map(|(draft, settings)| Op::Send { draft, settings }),
        1 => (0usize..2, 0usize..3).prop_map(|(draft, settings)| Op::CreateOnly { draft, settings }),
        2 => (0usize..TICKS.len()).prop_map(|index| Op::Tick { seconds: TICKS[index] }),
        1 => Just(Op::Died),
        1 => Just(Op::FailNextSpawn),
        1 => Just(Op::SettingsChanged),
        1 => (0usize..2).prop_map(|owner| Op::OwnerClosed { owner }),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ModelHeld {
    Outstanding,
    Consumed,
}

#[derive(Debug, Clone)]
struct ModelWarm {
    id: String,
    settings: usize,
    pinned: bool,
    provider: String,
}

/// The reference: what the slot should hold.
#[derive(Debug, Default)]
struct Model {
    enabled: bool,
    reservations: BTreeMap<String, (ModelHeld, usize)>,
    warm: Option<ModelWarm>,
    spawns: usize,
    fail_next: bool,
}

impl Model {
    fn stop_warm_if(&mut self, matches: impl Fn(&ModelWarm) -> bool) {
        if self.warm.as_ref().is_some_and(matches) {
            self.warm = None;
        }
    }
}

/// One case: the real slot and the model, step by step.
struct Run {
    world: World,
    model: Model,
    /// The reservation each of two drafts holds, as the app holds it.
    drafts: [Option<String>; 2],
    /// Warm processes a chat adopted, by provider.
    adopted: BTreeSet<String>,
    /// Every chat id created, to check a reserved id is used once.
    chats: BTreeSet<String>,
}

impl Run {
    fn new(enabled: bool) -> Self {
        Self {
            world: world_with(enabled),
            model: Model { enabled, ..Model::default() },
            drafts: [None, None],
            adopted: BTreeSet::new(),
            chats: BTreeSet::new(),
        }
    }

    fn slot(&self) -> &ChatPrewarm {
        &self.world.core.chat_prewarm
    }

    fn step(&mut self, op: &Op) -> Result<(), TestCaseError> {
        match *op {
            Op::Prewarm { draft, settings: index, owner } => self.prewarm(draft, index, owner)?,
            Op::Cancel { draft } => {
                if let Some(id) = self.drafts[draft].take() {
                    let expected = self.model.reservations.get(&id).map(|(held, _)| *held) == Some(ModelHeld::Outstanding);
                    if expected {
                        self.model.reservations.remove(&id);
                        self.model.stop_warm_if(|warm| warm.id == id);
                    }
                    prop_assert_eq!(self.slot().cancel(&self.world.core, &id), expected, "cancel {}", id);
                }
            }
            Op::CancelUnknown => {
                prop_assert!(!self.slot().cancel(&self.world.core, "00000000-0000-4000-8000-00000000dead"));
            }
            Op::Send { draft, settings: index } => {
                let id = self.create(draft, index)?;
                self.start(&id, index)?;
            }
            Op::CreateOnly { draft, settings: index } => {
                self.create(draft, index)?;
            }
            Op::Tick { seconds } => {
                self.slot().tick(&self.world.core, Instant::now() + Duration::from_secs(seconds));
                let expires = |warm: &ModelWarm| if warm.pinned { seconds >= PIN.as_secs() } else { seconds >= IDLE_TTL.as_secs() };
                self.model.stop_warm_if(expires);
                if seconds >= IDLE_TTL.as_secs() {
                    let busy = self.model.warm.as_ref().map(|warm| warm.id.clone());
                    self.model
                        .reservations
                        .retain(|id, (held, _)| *held != ModelHeld::Outstanding || Some(id) == busy.as_ref());
                }
            }
            Op::Died => {
                if let Some(warm) = self.model.warm.take() {
                    self.world.log.lock().unwrap().feeds.remove(&warm.provider);
                    // The worker takes it from the slot under the lock and
                    // stops it, ledger file last, outside the lock.
                    eventually("the slot drops the dead process", || {
                        self.slot().warm_id().is_none() && ledger(&self.world).is_empty()
                    });
                }
            }
            Op::FailNextSpawn => {
                self.world.log.lock().unwrap().fail_warm = true;
                self.model.fail_next = true;
            }
            Op::SettingsChanged => {
                self.slot().stop_all(&self.world.core);
                self.model.warm = None;
            }
            Op::OwnerClosed { owner } => {
                self.slot().release_owner(&self.world.core, OWNERS[owner]);
                let released: Vec<String> = self
                    .model
                    .reservations
                    .iter()
                    .filter(|(_, (held, holder))| *held == ModelHeld::Outstanding && *holder == owner)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in &released {
                    self.model.reservations.remove(id);
                }
                self.model.stop_warm_if(|warm| released.contains(&warm.id));
            }
        }
        self.check()
    }

    fn prewarm(&mut self, draft: usize, index: usize, owner: usize) -> Result<(), TestCaseError> {
        let asked = self.drafts[draft].clone();
        let answer = prewarm_as(&self.world, &settings(index), asked.as_deref(), Some(OWNERS[owner]));
        settle(&self.world);
        let skipped = |reason| PrewarmChatResult { reserved_id: None, outcome: PrewarmOutcome::Skipped, reason: Some(reason) };
        if !self.model.enabled {
            prop_assert_eq!(answer, skipped(PrewarmSkipReason::Disabled));
            return Ok(());
        }
        let held = asked.as_ref().and_then(|id| self.model.reservations.get(id)).map(|(held, _)| *held);
        if held == Some(ModelHeld::Consumed) {
            prop_assert_eq!(answer, skipped(PrewarmSkipReason::Consumed));
            self.drafts[draft] = None;
            return Ok(());
        }
        let own = asked.filter(|_| held == Some(ModelHeld::Outstanding));
        if self.model.warm.as_ref().is_some_and(|warm| warm.pinned && Some(&warm.id) != own.as_ref()) {
            prop_assert_eq!(answer, skipped(PrewarmSkipReason::Pinned));
            return Ok(());
        }
        let Some(id) = answer.reserved_id.clone() else {
            return Err(TestCaseError::fail(format!("no reservation: {answer:?}")));
        };
        if let Some(own) = &own {
            prop_assert_eq!(&id, own, "a draft keeps its id");
        } else {
            prop_assert!(!self.model.reservations.contains_key(&id) && !self.chats.contains(&id), "a fresh id is new");
        }
        self.drafts[draft] = Some(id.clone());
        self.model.reservations.insert(id.clone(), (ModelHeld::Outstanding, owner));
        if self.model.warm.as_ref().is_some_and(|warm| warm.id == id && warm.settings == index) {
            prop_assert_eq!(answer.outcome, PrewarmOutcome::Kept);
            return Ok(());
        }
        prop_assert_eq!(answer.outcome, PrewarmOutcome::Warming);
        self.model.warm = None;
        if std::mem::take(&mut self.model.fail_next) {
            return Ok(());
        }
        self.model.spawns += 1;
        self.model.warm = Some(ModelWarm { id, settings: index, pinned: false, provider: format!("warm-{}", self.model.spawns) });
        Ok(())
    }

    /// The create of Send: with the draft's reservation, which the app hands
    /// over whatever becomes of it.
    fn create(&mut self, draft: usize, index: usize) -> Result<String, TestCaseError> {
        let asked = self.drafts[draft].take();
        let honoured = self.model.enabled
            && asked.as_ref().is_some_and(|id| self.model.reservations.get(id).map(|(held, _)| *held) == Some(ModelHeld::Outstanding));
        let id = create(&self.world, &settings(index), asked.as_deref());
        prop_assert!(self.chats.insert(id.clone()), "a chat id is used once: {}", id);
        prop_assert_eq!(Some(&id) == asked.as_ref(), honoured, "the reserved id is used only while outstanding");
        if honoured {
            self.model.reservations.get_mut(&id).unwrap().0 = ModelHeld::Consumed;
            if let Some(warm) = self.model.warm.as_mut().filter(|warm| warm.id == id) {
                warm.pinned = true;
            }
        }
        Ok(id)
    }

    fn start(&mut self, id: &str, index: usize) -> Result<(), TestCaseError> {
        crate::api::start_chat_session(&self.world.core, id.to_owned()).map_err(|error| TestCaseError::fail(error.to_string()))?;
        let runtime = runtime_of(&self.world, id).unwrap_or_default();
        let report = prewarm_report(&self.world, id);
        match self.model.warm.take() {
            Some(warm) if warm.id == id => {
                if warm.settings == index {
                    prop_assert_eq!(&runtime, &warm.provider, "adopted");
                    prop_assert_eq!(&report["outcome"], "adopted");
                    // No stale adoption: the warm request is the start's.
                    let log = self.world.log.lock().unwrap();
                    let number: usize = warm.provider.trim_start_matches("warm-").parse().unwrap();
                    prop_assert_eq!(log.fingerprinted.last(), log.warm.get(number - 1));
                    drop(log);
                    self.adopted.insert(warm.provider);
                } else {
                    prop_assert!(runtime.starts_with("cold-"), "a mismatch launches cold: {}", runtime);
                    prop_assert_eq!(&report["outcome"], "mismatch");
                }
            }
            other => {
                self.model.warm = other;
                prop_assert!(runtime.starts_with("cold-"), "no warm process of its id: {}", runtime);
                prop_assert!(report.is_null(), "a chat with no warm process reports none: {}", report);
            }
        }
        Ok(())
    }

    fn check(&self) -> Result<(), TestCaseError> {
        let slot = self.slot();
        prop_assert!(slot.wait_idle(Duration::from_secs(10)), "a replaced process ends");
        prop_assert_eq!(slot.warm_id(), self.model.warm.as_ref().map(|warm| warm.id.clone()));
        let expected_ledger: Vec<(String, String)> =
            self.model.warm.iter().map(|warm| (LEDGER_KIND.to_owned(), warm.id.clone())).collect();
        prop_assert_eq!(ledger(&self.world), expected_ledger, "ledger files are the live warm process");
        let log = self.world.log.lock().unwrap();
        if !self.model.enabled {
            prop_assert!(log.warm.is_empty(), "the kill switch spawns nothing");
        }
        // Replay the process log: a warm process spawns beside at most one
        // other that no chat adopted, and each one ends at most once.
        let mut live: BTreeSet<String> = BTreeSet::new();
        let mut ended: BTreeSet<String> = BTreeSet::new();
        for event in &log.events {
            let Some((provider, what)) = event.split_once(' ') else { continue };
            if !provider.starts_with("warm-") {
                continue;
            }
            match what {
                "spawn" => {
                    let beside = live.iter().filter(|other| !self.adopted.contains(*other)).count();
                    prop_assert!(beside <= 1, "{} spawned beside {:?}: {:?}", provider, live, log.events);
                    live.insert(provider.to_owned());
                }
                "stop" => {
                    prop_assert!(ended.insert(provider.to_owned()), "{} stopped twice", provider);
                    prop_assert!(!self.adopted.contains(provider), "{} adopted and stopped", provider);
                    live.remove(provider);
                }
                _ => {}
            }
        }
        let unadopted: Vec<&String> = live.iter().filter(|provider| !self.adopted.contains(*provider)).collect();
        prop_assert_eq!(unadopted.len(), usize::from(self.model.warm.is_some()), "live warm processes: {:?}", unadopted);
        Ok(())
    }

    /// The host goes away: nothing warm is left.
    fn shutdown(&self) -> Result<(), TestCaseError> {
        self.world.core.retire();
        prop_assert_eq!(self.slot().warm_id(), None);
        prop_assert!(ledger(&self.world).is_empty());
        let log = self.world.log.lock().unwrap();
        for provider in log.events.iter().filter_map(|event| event.strip_suffix(" spawn")).filter(|provider| provider.starts_with("warm-")) {
            let stopped = log.count(&format!("{provider} stop"));
            prop_assert!(stopped == 1 || self.adopted.contains(provider), "{} ended {} times", provider, stopped);
        }
        drop(log);
        // End every fake process, so the chats' reader threads let the core go.
        self.world.log.lock().unwrap().feeds.clear();
        Ok(())
    }
}

fn cases() -> u32 {
    std::env::var("BRIDGE_PREWARM_MODEL_CASES").ok().and_then(|cases| cases.parse().ok()).unwrap_or(32)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), max_shrink_iters: 200, ..ProptestConfig::default() })]

    #[test]
    fn random_draft_sessions(enabled in proptest::bool::weighted(0.9), ops in proptest::collection::vec(op(), 1..28)) {
        let mut run = Run::new(enabled);
        for op in &ops {
            run.step(op)?;
        }
        run.shutdown()?;
    }
}
