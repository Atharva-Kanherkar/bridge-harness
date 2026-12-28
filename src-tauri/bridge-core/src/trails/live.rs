//! The trail maintenance loop: follow new hard links shortly after the records
//! that carry them move, and tell clients once. For a person who groups the
//! sidebar by trail it also makes trails: by link here, and by reading new
//! chats on a thread of its own ([`start_placement`]).

use std::collections::{BTreeMap, HashSet};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use bridge_protocol::messages::{TrailMemberAdded, TrailsChanged};

use super::grouping::{self, Subjects};
use super::{auto, place};
use super::timeline::NoteSnapshot;
use crate::events::{CoreEvent, ReceiveError};
use crate::BridgeCore;

/// Events arriving within this window share one sweep.
pub const DEBOUNCE: Duration = Duration::from_millis(1500);

/// What an event means for trails.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Relevance {
    None,
    /// A new link may exist (a chat was created or forked); sweep, and say
    /// something only if the sweep found one.
    Links,
    /// A member's own state may have moved (checks, a draft, attention):
    /// sweep and always send a refetch hint.
    State,
}

pub fn relevance(event: &CoreEvent) -> Relevance {
    match event {
        CoreEvent::StateChanged | CoreEvent::StateChangedScoped(_) => Relevance::Links,
        // A person changed a trail (added an issue, created one from a chat):
        // its new members may need reading from GitHub and watching. The
        // loop's own announcements carry additions or no trail, so it never
        // wakes itself.
        CoreEvent::TrailsChanged(changed) if changed.trail_id.is_some() && changed.added.is_empty() => Relevance::Links,
        CoreEvent::GithubSessionPrsChanged { .. }
        | CoreEvent::GithubChecksChanged { .. }
        | CoreEvent::GithubCiFinished { .. }
        | CoreEvent::OutgoingChanged { .. }
        | CoreEvent::NotesPageChanged(_)
        | CoreEvent::AttentionChanged => Relevance::State,
        _ => Relevance::None,
    }
}

/// Sweep every open trail and publish what joined, one notification per
/// trail. With `hint`, also publish a plain refetch hint when there are
/// trails, whether or not anything was added.
pub fn sweep_and_publish(core: &Arc<BridgeCore>, hint: bool) -> Vec<TrailMemberAdded> {
    let any = core.with_read(|db| super::store::list(db, false)).map(|trails| !trails.is_empty()).unwrap_or(false);
    if !any {
        return Vec::new();
    }
    let notes = NoteSnapshot::all(core.notes.as_ref());
    let now = chrono::Utc::now().to_rfc3339();
    // Look for something to add on a read connection first: the walk over
    // every trail's chats, drafts and notes used to run under the store
    // mutex on every state change, for seconds on a large history, and
    // almost always found nothing.
    let pending = core.with_read(|db| auto::has_pending(db, &notes)).unwrap_or(true);
    let added = if !pending {
        Vec::new()
    } else {
        let db = core.db.lock().unwrap();
        match auto::sweep(&db, &notes, &now) {
            Ok(added) => added,
            Err(error) => {
                eprintln!("trails: sweep failed: {error}");
                Vec::new()
            }
        }
    };
    publish_added(core, &added);
    // Additions name only the trails that gained a member; a state event in
    // the same batch may have moved any other trail, so it still refetches.
    if hint {
        core.events.publish(CoreEvent::TrailsChanged(TrailsChanged { trail_id: None, added: Vec::new() }));
    }
    added
}

/// Watch every open pull request on an open trail, so the poller carries its
/// checks and state into the stored snapshot (and so the Trails list) with no
/// chat or trail page open. Merged and closed ones are left alone; arming is
/// idempotent and keeps each PR's cadence. Returns how many are watched.
pub fn arm_trail_pulls(core: &Arc<BridgeCore>) -> usize {
    // Every chat row of each trail PR, newest snapshot first: the same PR can
    // be attached from several workspaces, and an archived one leaves its row.
    let rows: Vec<(String, String, i64, String, String, Option<String>)> = {
        let db = core.db.lock().unwrap();
        let statement = db.prepare(
            "SELECT p.url, p.workspace_id, p.number, p.head_branch, p.title, json_extract(p.snapshot,'$.state') FROM trail_members m
             JOIN trails t ON t.id=m.trail_id AND t.archived_at IS NULL
             JOIN session_pull_requests p ON p.url=m.ref
             WHERE m.kind='pullRequest'
             ORDER BY p.url, p.snapshot IS NULL, p.fetched_at DESC, p.created_at DESC",
        );
        match statement.and_then(|mut statement| {
            statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)))?.collect()
        }) {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!("trails: could not list trail pull requests: {error}");
                return 0;
            }
        }
    };
    let mut watched = 0;
    let mut current: Option<(String, bool)> = None;
    for (url, workspace_id, number, head_branch, title, state) in rows {
        // The newest snapshot decides whether the PR is still open; then the
        // first attachment whose workspace still resolves is armed.
        let open = match &current {
            Some((seen, open)) if *seen == url => *open,
            _ => {
                let open = state.as_deref().unwrap_or("open") == "open";
                current = Some((url.clone(), open));
                open
            }
        };
        if !open {
            continue;
        }
        let Ok(path) = core.workspace_path(&workspace_id) else { continue };
        core.github_poller.watch_attached(&workspace_id, std::path::PathBuf::from(path), number as u64, &head_branch, &title);
        watched += 1;
        // Armed once; this PR's other rows are skipped.
        current = Some((url, false));
    }
    watched
}

/// The most read-then-sweep rounds one pass runs.
const MAX_READ_ROUNDS: usize = 8;

/// Read from GitHub what the trails still lack (issue snapshots, PRs'
/// closing references), outside the database lock; if anything landed, the
/// links may bring new members, so sweep again and tell clients. Members a
/// sweep brings in are read in the same pass: the events it publishes never
/// wake this loop, so nothing else would read them.
pub fn read_github(core: &Arc<BridgeCore>) {
    for _ in 0..MAX_READ_ROUNDS {
        if !super::issues::read_missing(core).stored {
            break;
        }
        if sweep_and_publish(core, true).is_empty() {
            break;
        }
    }
}

/// Follow what new members bring, and keep of all of it what is worth telling
/// the person: nothing about chats from before they chose trails, and one
/// notice for a trail that was just made, not one for each of its records.
fn worth_telling(
    db: &rusqlite::Connection,
    notes: &NoteSnapshot,
    mut added: Vec<TrailMemberAdded>,
    enabled_at: Option<&str>,
    now: &str,
) -> Result<Vec<TrailMemberAdded>, crate::BridgeError> {
    let swept = auto::sweep(db, notes, now)?;
    let made: HashSet<String> = added.iter().filter(|added| added.new_trail).map(|added| added.trail_id.clone()).collect();
    let moment = |at: &str| chrono::DateTime::parse_from_rfc3339(at).ok();
    let since = enabled_at.and_then(moment);
    let mut recent: HashSet<String> = HashSet::new();
    for item in &added {
        let started = grouping::chat(db, &item.member.reference)?.and_then(|chat| moment(&chat.started));
        if started.zip(since).is_some_and(|(started, since)| started >= since) {
            recent.insert(if item.new_trail { item.trail_id.clone() } else { item.member.reference.clone() });
        }
    }
    let joined: HashSet<String> = added.iter().map(|added| added.trail_id.clone()).collect();
    added.retain(|item| recent.contains(if item.new_trail { &item.trail_id } else { &item.member.reference }));
    let told: HashSet<String> = added.iter().map(|added| added.trail_id.clone()).collect();
    added.extend(swept.into_iter().filter(|item| !made.contains(&item.trail_id) && (!joined.contains(&item.trail_id) || told.contains(&item.trail_id))));
    Ok(added)
}

/// Make the trails that links already describe, when the person asked for
/// that. Returns whether they did.
pub fn group_and_publish(core: &Arc<BridgeCore>, subjects: &mut Subjects) -> Result<bool, crate::BridgeError> {
    let plan = core.with_read(|db| {
        if grouping::setting(db)?.enabled { grouping::prepare(db, subjects, chrono::Utc::now()).map(Some) } else { Ok(None) }
    })?;
    let Some(plan) = plan else { return Ok(false) };
    if plan.is_empty() {
        return Ok(true);
    }
    let notes = NoteSnapshot::all(core.notes.as_ref());
    let now = chrono::Utc::now().to_rfc3339();
    let told = {
        let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let setting = grouping::setting(&db)?;
        if !setting.enabled {
            return Ok(false);
        }
        let added = grouping::apply(&db, &plan, &now)?;
        worth_telling(&db, &notes, added, setting.enabled_at.as_deref(), &now)?
    };
    announce(core, &told);
    Ok(true)
}

/// Tell clients what joined, and to read the trails again: some of what
/// changed may not be worth a notice.
fn announce(core: &Arc<BridgeCore>, told: &[TrailMemberAdded]) {
    publish_added(core, told);
    core.events.publish(CoreEvent::TrailsChanged(TrailsChanged { trail_id: None, added: Vec::new() }));
}

/// How long after something moved the new chats are read. A chat is named
/// and answered in that time, and its name says more than its first message.
const PLACEMENT_SETTLE: Duration = Duration::from_secs(20);
/// Chats also come due with time: one that gets no reply, a failed read.
const PLACEMENT_IDLE: Duration = Duration::from_secs(300);
/// Between reads, so a backlog never runs turns back to back.
const PLACEMENT_PAUSE: Duration = Duration::from_secs(3);
/// Every read shares one scratch directory.
const PLACEMENT_SCRATCH: &str = "trail-runs";

/// Read one batch of new chats with a model. False when none is due.
fn place_new_chats(core: &Arc<BridgeCore>, subjects: &mut Subjects) -> Result<bool, crate::BridgeError> {
    let registry = &core.adapter_registry;
    let scratch = core.chat_scratch_dir(PLACEMENT_SCRATCH);
    let settled = place::read_once(
        core,
        subjects,
        chrono::Utc::now,
        &|harness| registry.descriptor(harness).is_some_and(|descriptor| descriptor.available),
        &|harness, model, instructions, prompt| crate::title_jobs_live::one_hidden_turn(registry, &scratch, harness, model, instructions, prompt, None),
    )?;
    let Some(settled) = settled else { return Ok(false) };
    follow_placed(core, settled)?;
    Ok(true)
}

/// Bring in what the placed chats carry with them, and tell clients.
fn follow_placed(core: &Arc<BridgeCore>, settled: place::Settled) -> Result<(), crate::BridgeError> {
    if let Some(trail_id) = settled.added.first().map(|added| added.trail_id.clone()) {
        let notes = NoteSnapshot::all(core.notes.as_ref());
        let now = chrono::Utc::now().to_rfc3339();
        let told = {
            let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let enabled_at = grouping::setting(&db)?.enabled_at;
            worth_telling(&db, &notes, settled.added, enabled_at.as_deref(), &now)?
        };
        announce(core, &told);
        // The pull requests and issues that came along still have to be read
        // from GitHub and watched. That is the other thread's work, and only
        // an edit without additions wakes it.
        core.events.publish(CoreEvent::TrailsChanged(TrailsChanged { trail_id: Some(trail_id), added: Vec::new() }));
    } else if settled.asked > 0 {
        announce(core, &[]);
    }
    Ok(())
}

/// The thread that reads new chats. It sleeps until told that something
/// moved, and costs nothing for a person who does not group by trail.
fn start_placement(core: Arc<BridgeCore>) -> mpsc::Sender<()> {
    let (poke, poked) = mpsc::channel();
    let started = std::thread::Builder::new().name("bridge-trail-placement".into()).spawn(move || {
        let mut subjects = Subjects::default();
        loop {
            match poked.recv_timeout(PLACEMENT_IDLE) {
                Ok(()) => {
                    std::thread::sleep(PLACEMENT_SETTLE);
                    while poked.try_recv().is_ok() {}
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
            loop {
                match place_new_chats(&core, &mut subjects) {
                    Ok(true) => std::thread::sleep(PLACEMENT_PAUSE),
                    Ok(false) => break,
                    Err(error) => {
                        eprintln!("trails: placing new chats failed: {error}");
                        break;
                    }
                }
            }
        }
    });
    if let Err(error) = started {
        eprintln!("trails: new chats will not be read: {error}");
    }
    poke
}

pub fn publish_added(core: &Arc<BridgeCore>, added: &[TrailMemberAdded]) {
    let mut by_trail: BTreeMap<&str, Vec<TrailMemberAdded>> = BTreeMap::new();
    for item in added {
        by_trail.entry(item.trail_id.as_str()).or_default().push(item.clone());
    }
    for (trail_id, added) in by_trail {
        core.events.publish(CoreEvent::TrailsChanged(TrailsChanged { trail_id: Some(trail_id.to_owned()), added }));
    }
}

/// How often the loop looks for an event while a retry is pending.
const RETRY_TICK: Duration = Duration::from_millis(250);

enum Wake {
    Event(CoreEvent),
    Retry,
    Lagged,
    Closed,
}

/// The next event, or the moment the earliest failed GitHub read is due
/// again, whichever comes first. With no retry pending it blocks on events
/// alone; with one it looks for events every [`RETRY_TICK`] and re-reads the
/// deadline each time, so a read that succeeds meanwhile clears it.
fn next_wake(core: &BridgeCore, events: &mut crate::events::EventReceiver) -> Wake {
    loop {
        let Some(due) = core.trail_reads.next_retry() else {
            return match events.blocking_recv() {
                Ok(event) => Wake::Event(event),
                Err(ReceiveError::Lagged(_)) => Wake::Lagged,
                Err(ReceiveError::Closed) => Wake::Closed,
            };
        };
        match events.poll() {
            Ok(Some(event)) => return Wake::Event(event),
            Ok(None) => {}
            Err(ReceiveError::Lagged(_)) => return Wake::Lagged,
            Err(ReceiveError::Closed) => return Wake::Closed,
        }
        let now = std::time::Instant::now();
        if due <= now {
            return Wake::Retry;
        }
        std::thread::sleep((due - now).min(RETRY_TICK));
    }
}

/// Started by both hosts with the other maintenance loops.
pub fn start_trail_maintenance(core: Arc<BridgeCore>) {
    let mut events = core.events.subscribe();
    std::thread::Builder::new()
        .name("bridge-trails".into())
        .spawn(move || {
            let placement = start_placement(core.clone());
            let mut subjects = Subjects::default();
            let mut group = || match group_and_publish(&core, &mut subjects) {
                Ok(true) => {
                    if placement.send(()).is_err() {
                        eprintln!("trails: nothing is reading new chats");
                    }
                }
                Ok(false) => {}
                Err(error) => eprintln!("trails: grouping failed: {error}"),
            };
            group();
            sweep_and_publish(&core, false);
            read_github(&core);
            arm_trail_pulls(&core);
            loop {
                let first = match next_wake(&core, &mut events) {
                    Wake::Event(event) => relevance(&event),
                    // A failed GitHub read is due again; nothing else would
                    // ask for it, so read now.
                    Wake::Retry => {
                        read_github(&core);
                        arm_trail_pulls(&core);
                        continue;
                    }
                    // Missed events may have carried links: sweep anyway.
                    Wake::Lagged => Relevance::State,
                    Wake::Closed => break,
                };
                if first == Relevance::None {
                    continue;
                }
                std::thread::sleep(DEBOUNCE);
                let mut strongest = first;
                loop {
                    match events.try_next() {
                        Ok(event) => strongest = strongest.max(relevance(&event)),
                        Err(true) => strongest = Relevance::State,
                        Err(false) => break,
                    }
                }
                group();
                sweep_and_publish(&core, strongest == Relevance::State);
                read_github(&core);
                arm_trail_pulls(&core);
            }
        })
        .ok();
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::messages::{TrailAddedBy, TrailMemberKind, TrailMemberRef};

    #[test]
    fn trails_changed_is_not_relevant_to_itself() {
        assert_eq!(relevance(&CoreEvent::TrailsChanged(TrailsChanged { trail_id: None, added: Vec::new() })), Relevance::None);
        let announced = TrailMemberAdded {
            trail_id: "t".into(),
            trail_title: "T".into(),
            member: TrailMemberRef { kind: TrailMemberKind::Issue, reference: "https://github.com/o/r/issues/1".into() },
            label: "Issue #1".into(),
            new_trail: false,
        };
        assert_eq!(relevance(&CoreEvent::TrailsChanged(TrailsChanged { trail_id: Some("t".into()), added: vec![announced] })), Relevance::None);
        // A person's edit wakes the loop, so a new issue or PR is read and watched.
        assert_eq!(relevance(&CoreEvent::TrailsChanged(TrailsChanged { trail_id: Some("t".into()), added: Vec::new() })), Relevance::Links);
        assert_eq!(relevance(&CoreEvent::StateChanged), Relevance::Links);
        assert_eq!(relevance(&CoreEvent::OutgoingChanged { session_id: "s".into(), id: "o".into() }), Relevance::State);
    }

    #[test]
    fn a_placed_chat_wakes_the_loop_that_reads_and_watches_its_pull_requests() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let url = "https://github.com/o/r/pull/12";
        let added = {
            let db = core.db.lock().unwrap();
            for id in ["a", "b"] {
                crate::trails::timeline::tests::add_session(&db, id, "claude", id, Some("2026-12-24T00:00:00Z"));
            }
            crate::trails::timeline::tests::attach_pr(&db, "b", url, "t", None);
            grouping::form(&db, &["a".into(), "b".into()], None, TrailAddedBy::Auto, "t").unwrap()
        };
        let mut events = core.events.subscribe();
        let wakes = |events: &mut crate::events::EventReceiver| {
            let mut wakes = 0;
            while let Ok(event) = events.try_recv() {
                wakes += usize::from(relevance(&event) == Relevance::Links);
            }
            wakes
        };
        follow_placed(&core, place::Settled { added, asked: 0 }).unwrap();
        assert_eq!(wakes(&mut events), 1);
        let pull = TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: url.into() };
        assert!(crate::trails::store::trail_of(&core.db.lock().unwrap(), &pull).unwrap().is_some(), "the pull request came along");
        follow_placed(&core, place::Settled { added: Vec::new(), asked: 1 }).unwrap();
        assert_eq!(wakes(&mut events), 0, "a question brings nothing to read");
    }

    #[test]
    fn a_state_batch_still_sends_the_plain_hint_when_another_trail_gains_a_member() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        {
            let db = core.db.lock().unwrap();
            crate::trails::timeline::tests::add_session(&db, "a", "codex", "A", None);
            crate::trails::timeline::tests::add_session(&db, "b", "codex", "B", None);
            crate::trails::timeline::tests::attach_pr(&db, "a", "https://github.com/o/r/pull/12", "t", None);
            for (title, session) in [("A", "a"), ("B", "b")] {
                let trail = crate::trails::store::create(&db, title, None, "t0").unwrap();
                crate::trails::store::add_member(&db, &trail.id, &TrailMemberRef { kind: TrailMemberKind::Session, reference: session.into() }, TrailAddedBy::Person, "t0").unwrap();
            }
        }
        let mut events = core.events.subscribe();
        assert_eq!(sweep_and_publish(&core, true).len(), 1, "trail A gains its PR");
        let (mut targeted, mut plain) = (0, 0);
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::TrailsChanged(changed) = event {
                if changed.trail_id.is_some() { targeted += 1 } else { plain += 1 }
            }
        }
        assert_eq!(targeted, 1);
        assert_eq!(plain, 1, "trail B's state may have moved in the same batch, so every trail refetches");
    }

    #[test]
    fn a_sweep_publishes_each_trails_additions_once() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        assert!(sweep_and_publish(&core, true).is_empty(), "no trails, nothing to do");
        {
            let db = core.db.lock().unwrap();
            crate::trails::timeline::tests::add_session(&db, "s1", "codex", "Build", None);
            crate::trails::timeline::tests::attach_pr(&db, "s1", "https://github.com/o/r/pull/12", "t", None);
            let trail = crate::trails::store::create(&db, "T", None, "t0").unwrap();
            crate::trails::store::add_member(&db, &trail.id, &TrailMemberRef { kind: TrailMemberKind::Session, reference: "s1".into() }, TrailAddedBy::Person, "t0").unwrap();
        }
        let mut events = core.events.subscribe();
        assert_eq!(sweep_and_publish(&core, true).len(), 1);
        let mut seen = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::TrailsChanged(changed) = event {
                if changed.trail_id.is_some() {
                    seen.push(changed);
                }
            }
        }
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].added[0].label, "PR #12 Archive a chat");
        sweep_and_publish(&core, true);
        let mut hints = 0;
        while let Ok(event) = events.try_recv() {
            if let CoreEvent::TrailsChanged(changed) = event {
                assert!(changed.added.is_empty() && changed.trail_id.is_none());
                hints += 1;
            }
        }
        assert_eq!(hints, 1, "a second sweep sends a plain hint, no additions");
    }
    fn trail_with_pr(core: &Arc<BridgeCore>, view: &crate::session_prs::SessionPrView) -> String {
        let db = core.db.lock().unwrap();
        crate::trails::timeline::tests::attach_pr(&db, "s", "https://github.com/o/r/pull/12", "2026-11-12T00:00:00Z", Some(view));
        let trail = crate::trails::store::create(&db, "Archive", None, "t0").unwrap();
        for member in [
            TrailMemberRef { kind: TrailMemberKind::Session, reference: "s".into() },
            TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: "https://github.com/o/r/pull/12".into() },
        ] {
            crate::trails::store::add_member(&db, &trail.id, &member, TrailAddedBy::Person, "t0").unwrap();
        }
        trail.id
    }

    fn state(core: &Arc<BridgeCore>) -> bridge_protocol::messages::TrailState {
        crate::api::list_trails(core, false).unwrap().trails[0].state
    }

    #[test]
    fn open_trail_prs_are_watched_and_merged_ones_are_not() {
        use crate::github_surface::{CheckConclusion, PullRequestState};
        let (_scratch, core, _repo) = crate::session_prs::tests::fixture();
        let trail = trail_with_pr(&core, &crate::trails::timeline::tests::view(PullRequestState::Open, vec![("test", Some(CheckConclusion::Success))]));
        assert!(!core.github_poller.is_watching("w", 12), "nothing has read the PR since launch");
        assert_eq!(arm_trail_pulls(&core), 1);
        assert!(core.github_poller.is_watching("w", 12));
        assert_eq!(arm_trail_pulls(&core), 1, "arming twice is harmless");

        let (_scratch, merged_core, _repo) = crate::session_prs::tests::fixture();
        trail_with_pr(&merged_core, &crate::trails::timeline::tests::view(PullRequestState::Merged, vec![]));
        assert_eq!(arm_trail_pulls(&merged_core), 0);
        assert!(!merged_core.github_poller.is_watching("w", 12));

        // An archived trail's PRs are not watched either.
        crate::trails::store::set_archived(&core.db.lock().unwrap(), &trail, true, "t1").unwrap();
        let (_scratch, archived_core, _repo) = crate::session_prs::tests::fixture();
        let archived = trail_with_pr(&archived_core, &crate::trails::timeline::tests::view(PullRequestState::Open, vec![]));
        crate::trails::store::set_archived(&archived_core.db.lock().unwrap(), &archived, true, "t1").unwrap();
        assert_eq!(arm_trail_pulls(&archived_core), 0);
    }

    #[test]
    fn a_failing_check_and_a_merge_move_a_trail_without_a_read() {
        use crate::github_surface::{CheckConclusion, PullRequestState};
        let (scratch, core, _repo) = crate::session_prs::tests::fixture();
        trail_with_pr(&core, &crate::trails::timeline::tests::view(PullRequestState::Open, vec![("test", Some(CheckConclusion::Success))]));
        assert_eq!(state(&core), bridge_protocol::messages::TrailState::InProgress);
        // CI goes red on GitHub. No chat, no trail page, no refresh.
        std::fs::write(
            scratch.path().join("checks.json"),
            r#"[{"name":"test","state":"FAILURE","bucket":"fail","link":"https://ci/test","workflow":"CI"}]"#,
        )
        .unwrap();
        arm_trail_pulls(&core);
        core.github_poller.poll_once(&core);
        let listed = crate::api::list_trails(&core, false).unwrap().trails.remove(0);
        assert_eq!(listed.state, bridge_protocol::messages::TrailState::NeedsYou);
        assert_eq!(listed.needs_you_reason.as_deref(), Some("test is failing on #12"));
        // Fixed and merged.
        std::fs::write(scratch.path().join("checks.json"), r#"[{"name":"test","state":"SUCCESS","bucket":"pass","link":"","workflow":"CI"}]"#).unwrap();
        let path = scratch.path().join("brief.json");
        let mut brief: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        brief["state"] = serde_json::json!("MERGED");
        std::fs::write(&path, brief.to_string()).unwrap();
        core.github_poller.due_now();
        core.github_poller.poll_once(&core);
        assert_eq!(state(&core), bridge_protocol::messages::TrailState::Shipped);
        assert_eq!(arm_trail_pulls(&core), 0, "a merged PR is no longer armed");
    }
    /// The session PR fixture, with a `gh` that also answers closing
    /// references and issue reads.
    fn fixture_with_issues() -> (tempfile::TempDir, Arc<BridgeCore>) {
        let (scratch, core, _repo) = crate::session_prs::tests::fixture();
        std::fs::write(scratch.path().join("closing.json"), r#"{"closingIssuesReferences":[{"url":"https://github.com/o/r/issues/41"}]}"#).unwrap();
        std::fs::write(
            scratch.path().join("issue.json"),
            r#"{"number":41,"title":"Archived chats stay searchable","body":"For 90 days.","state":"OPEN","stateReason":"","author":{"login":"mika"},
                "labels":[],"comments":[],"createdAt":"2026-11-09T09:00:00Z","updatedAt":"2026-11-09T09:00:00Z","closedAt":null,
                "url":"https://github.com/o/r/issues/41","closedByPullRequestsReferences":[{"url":"https://github.com/o/r/pull/12"}]}"#,
        )
        .unwrap();
        let gh = scratch.path().join("gh");
        crate::test_exec::write_executable(
            &gh,
            r#"#!/bin/sh
root=$(dirname "$0")
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr view") case "$*" in *closingIssuesReferences*) cat "$root/closing.json" ;; *) cat "$root/brief.json" ;; esac ;;
  "pr checks") cat "$root/checks.json" ;;
  "issue view") cat "$root/issue.json" ;;
  *) exit 1 ;;
esac
"#,
        )
        .unwrap();
        (scratch, core)
    }

    #[test]
    fn an_issue_a_read_brings_in_is_read_in_the_same_pass() {
        use crate::github_surface::PullRequestState;
        let (_scratch, core) = fixture_with_issues();
        let trail = trail_with_pr(&core, &crate::trails::timeline::tests::view(PullRequestState::Merged, vec![]));
        // One pass: the PR's closing reference is read, the sweep adds the
        // issue, and the issue itself is read too, with no other event.
        read_github(&core);
        let db = core.db.lock().unwrap();
        let members = crate::trails::store::members(&db, &trail).unwrap();
        assert!(members.iter().any(|member| member.kind == TrailMemberKind::Issue && member.reference == "https://github.com/o/r/issues/41"), "{members:?}");
        assert!(crate::trails::issues::get(&db, "https://github.com/o/r/issues/41").unwrap().is_some(), "the issue that joined must have been read");
        let (issues, pulls) = crate::trails::issues::missing(&db).unwrap();
        assert!(issues.is_empty() && pulls.is_empty(), "nothing left unread: {issues:?} {pulls:?}");
    }
    #[test]
    fn a_failed_read_wakes_the_loop_when_it_is_due() {
        // `for_tests` has no `gh`: every GitHub read fails, as offline.
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        let url = "https://github.com/o/r/issues/77";
        {
            let db = core.db.lock().unwrap();
            let trail = crate::trails::store::create(&db, "T", None, "t0").unwrap();
            crate::trails::store::add_member(&db, &trail.id, &TrailMemberRef { kind: TrailMemberKind::Issue, reference: url.into() }, TrailAddedBy::Person, "t0").unwrap();
        }
        start_trail_maintenance(core.clone());
        let until = |done: &dyn Fn() -> bool| {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while std::time::Instant::now() < deadline {
                if done() {
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            false
        };
        assert!(until(&|| core.trail_reads.failed_at(url).is_some()), "the first read fails offline");
        // The backoff runs out with nothing published at all.
        core.trail_reads.backdate(url, crate::trails::issues::RETRY_AFTER + std::time::Duration::from_secs(1));
        let backdated = core.trail_reads.failed_at(url).unwrap();
        assert!(until(&|| core.trail_reads.failed_at(url).is_some_and(|at| at > backdated)), "the due read must be tried again without an event");
    }
    #[test]
    fn arming_tries_every_attachment_of_a_trail_pr() {
        // The same PR attached from two workspaces; archiving one leaves its
        // link row behind. Whichever is archived, the live one is armed.
        for archived in ["w1", "w2"] {
            let dir = tempfile::tempdir().unwrap();
            let core = Arc::new(BridgeCore::for_tests(dir.path()));
            {
                let db = core.db.lock().unwrap();
                db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P',?1,'now')", rusqlite::params![dir.path().to_str().unwrap()]).unwrap();
                for (workspace, session) in [("w1", "s1"), ("w2", "s2")] {
                    let path = dir.path().join(workspace);
                    std::fs::create_dir_all(&path).unwrap();
                    db.execute(
                        "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES(?1,'p','c','t','main',?2,'idle','now')",
                        rusqlite::params![workspace, path.to_str().unwrap()],
                    )
                    .unwrap();
                    db.execute(
                        "INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source,kind,depth,title) VALUES(?1,?2,'codex','Chat','idle','estimated','direct',0,'Chat')",
                        rusqlite::params![session, workspace],
                    )
                    .unwrap();
                    db.execute(
                        "INSERT INTO session_pull_requests(session_id,workspace_id,repo_host,repo_owner,repo_name,number,url,title,head_branch,head_sha,attribution,created_at)
                         VALUES(?1,?2,'github.com','o','r',12,'https://github.com/o/r/pull/12','PR','feat/pr','abc','manual','now')",
                        rusqlite::params![session, workspace],
                    )
                    .unwrap();
                }
                let trail = crate::trails::store::create(&db, "T", None, "t0").unwrap();
                crate::trails::store::add_member(&db, &trail.id, &TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: "https://github.com/o/r/pull/12".into() }, TrailAddedBy::Person, "t0").unwrap();
                crate::workspaces::archive_workspace_records(&db, archived, 0, || Ok(())).unwrap();
            }
            let live = if archived == "w1" { "w2" } else { "w1" };
            assert_eq!(arm_trail_pulls(&core), 1, "archived {archived}");
            assert!(core.github_poller.is_watching(live, 12), "archived {archived}: the PR is armed under {live}");
            assert!(!core.github_poller.is_watching(archived, 12));
        }
    }

    /// A chat that built a pull request and one that reviews it, both started
    /// `ago` before now.
    fn built_and_reviewed(core: &Arc<BridgeCore>, number: u32, ago: chrono::Duration) {
        let started = (chrono::Utc::now() - ago).to_rfc3339();
        let db = core.db.lock().unwrap();
        let url = format!("https://github.com/o/r/pull/{number}");
        for (role, title, said) in [("build", "Archive a chat", "let people archive a chat".to_owned()), ("review", "Review", format!("{url} review this"))] {
            let id = format!("{role}-{number}");
            crate::trails::timeline::tests::add_session(&db, &id, "codex", title, Some(&started));
            db.execute(
                "INSERT INTO session_entries(id,session_id,sequence,kind,payload,context_visibility,created_at) VALUES(?1,?1,1,'user.message',?2,'eligible',?3)",
                rusqlite::params![id, serde_json::json!({ "text": said }).to_string(), started],
            )
            .unwrap();
        }
        crate::trails::timeline::tests::attach_pr(&db, &format!("build-{number}"), &url, &started, None);
    }

    fn told(events: &mut crate::events::EventReceiver) -> Vec<TrailsChanged> {
        std::iter::from_fn(|| events.try_recv().ok())
            .filter_map(|event| match event {
                CoreEvent::TrailsChanged(changed) => Some(changed),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn turning_it_on_groups_at_once_and_says_nothing_about_old_chats() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        built_and_reviewed(&core, 12, chrono::Duration::days(2));
        assert!(!group_and_publish(&core, &mut Subjects::default()).unwrap());
        assert!(crate::api::list_trails(&core, true).unwrap().trails.is_empty(), "off by default, so nothing is made");
        let preview = crate::api::get_trail_grouping(&core, true).unwrap();
        assert_eq!(preview.preview.map(|preview| (preview.chats, preview.trails)), Some((2, 1)));

        let mut events = core.events.subscribe();
        crate::api::set_trail_grouping(&core, true).unwrap();
        let heard = told(&mut events);
        assert!(!heard.is_empty() && heard.iter().all(|changed| changed.added.is_empty()), "{heard:?}");
        let trails = crate::api::list_trails(&core, true).unwrap().trails;
        assert_eq!((trails.len(), trails[0].title.as_str(), trails[0].session_ids.len()), (1, "Archive a chat", 2));
        assert_eq!(trails[0].member_count, 3, "the pull request came along");
        assert!(told(&mut events).is_empty(), "and nothing is said about it later");
        assert_eq!(crate::api::get_trail_grouping(&core, true).unwrap().preview, None);
    }

    #[test]
    fn a_trail_made_of_new_chats_is_one_notice() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        crate::api::set_trail_grouping(&core, true).unwrap();
        built_and_reviewed(&core, 12, -chrono::Duration::seconds(1));
        let mut events = core.events.subscribe();
        assert!(group_and_publish(&core, &mut Subjects::default()).unwrap());
        sweep_and_publish(&core, false);
        let notices: Vec<_> = told(&mut events).into_iter().filter(|changed| !changed.added.is_empty()).collect();
        assert_eq!(notices.len(), 1, "{notices:?}");
        assert!(notices[0].added.len() == 2 && notices[0].added.iter().all(|added| added.new_trail && added.member.kind == TrailMemberKind::Session));
    }

    #[test]
    fn ungrouping_keeps_the_chats_and_turning_it_off_keeps_the_trails() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        built_and_reviewed(&core, 12, chrono::Duration::days(2));
        built_and_reviewed(&core, 13, chrono::Duration::days(1));
        crate::api::set_trail_grouping(&core, true).unwrap();
        let trails = crate::api::list_trails(&core, true).unwrap().trails;
        assert_eq!(trails.len(), 2);
        assert_eq!(crate::api::dissolve_trail(&core, &trails[0].id).unwrap().chats, 2);
        assert!(crate::api::dissolve_trail(&core, &trails[0].id).is_err());
        crate::api::set_trail_grouping(&core, false).unwrap();
        crate::api::set_trail_grouping(&core, true).unwrap();
        assert_eq!(crate::api::list_trails(&core, true).unwrap().trails.len(), 1, "what was taken apart stays apart");
        let chats: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM sessions", [], |row| row.get(0)).unwrap();
        assert_eq!(chats, 4);
    }

    #[test]
    fn questions_are_listed_only_while_it_is_on() {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        {
            let db = core.db.lock().unwrap();
            for id in ["a", "b"] {
                crate::trails::timeline::tests::add_session(&db, id, "codex", id, Some(&chrono::Utc::now().to_rfc3339()));
            }
            db.execute("INSERT INTO trail_suggestions(session_id,with_session_id,title,created_at) VALUES('b','a','Docs dark mode','t')", []).unwrap();
        }
        assert!(crate::api::list_trails(&core, false).unwrap().suggestions.is_empty());
        crate::api::set_trail_grouping(&core, true).unwrap();
        assert_eq!(crate::api::list_trails(&core, false).unwrap().suggestions[0].with_session_id.as_deref(), Some("a"));
        let answered = crate::api::answer_trail_suggestion(&core, "b", true).unwrap();
        assert_eq!(answered.trail.unwrap().session_ids.len(), 2);
        assert!(crate::api::list_trails(&core, false).unwrap().suggestions.is_empty());
    }
}
