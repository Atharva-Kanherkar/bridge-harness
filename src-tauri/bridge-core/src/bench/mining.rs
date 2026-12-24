//! Finding the chats that can be replayed.
//!
//! Git never runs under the database lock, so the work alternates:
//! [`read_chats`] lists the chats, [`Miner::open`] indexes their repositories,
//! [`read_words`] loads the messages of the few whose work landed, and
//! [`Miner::mine`] decides.
//!
//! [`classify`] makes every decision and touches neither the database nor
//! Git: it sees a chat and a [`History`]. A chat is a task only when Bridge
//! can name the commit it started from, the request stands on its own, and the
//! change was accepted. Everything else leaves with one reason.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use bridge_protocol::messages::{BenchExcludedChat, BenchExclusion, BenchFamily, BenchModel, BenchOutcomeSource};
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::store::{OriginalUsage, Task};
use crate::{chat_changes, git, BridgeError};

/// A change reverted sooner than this was not accepted.
const REVERT_WINDOW: Duration = Duration::days(7);
/// Commits made this long before the chat's first message are still the
/// chat's: clocks differ, and the message is stored after it is sent.
const CLOCK_SLACK: Duration = Duration::minutes(5);
/// Commits of the default branch searched for a landing.
const LANDING_HISTORY: &str = "20000";
/// A first message shorter than this names no work.
const MIN_REQUEST_CHARS: usize = 12;
const MAX_MESSAGES: usize = 100;
const MAX_MESSAGE_CHARS: usize = 20_000;
/// The newest chats looked at in one call.
const MAX_CHATS: i64 = 2_000;
/// Snapshot chats that touched more than this are not matched path by path.
const MAX_SNAPSHOT_PATHS: usize = 60;
const GIT_THREADS: usize = 8;

/// One message of the person's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub text: String,
    pub at: Option<DateTime<Utc>>,
    pub has_attachments: bool,
}

/// The folder's state when the chat's first message was sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartState {
    pub head: String,
    pub dirty: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkedPullRequest {
    pub number: u64,
    pub title: String,
    pub head: String,
    /// GitHub said it was closed without merging, when Bridge last looked.
    pub closed: bool,
}

/// What the store knows about one chat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chat {
    pub session_id: String,
    pub workspace_id: String,
    pub title: String,
    /// Where its repository may be, best first. A worktree may be gone.
    pub folders: Vec<String>,
    pub model: Option<BenchModel>,
    pub messages: Vec<Message>,
    pub start_state: Option<StartState>,
    pub pull_requests: Vec<LinkedPullRequest>,
    pub verified: bool,
}

/// A commit on the default branch that brought a pull request in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Landing {
    pub commit: String,
    /// The default branch just before it.
    pub parent: String,
    pub is_merge: bool,
    pub at: DateTime<Utc>,
    pub subject: String,
}

/// The commits between a start and a reference.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Span {
    pub files: Vec<String>,
    /// When the earliest commit was first written. Survives a rebase.
    pub first_authored: Option<DateTime<Utc>>,
}

/// What a repository can say about finished work.
pub trait History {
    fn landing(&self, pull_request: u64) -> Option<Landing>;
    fn reverted(&self, landing: &Landing) -> bool;
    fn exists(&self, commit: &str) -> bool;
    fn is_ancestor(&self, ancestor: &str, descendant: &str) -> bool;
    fn fork_point(&self, left: &str, right: &str) -> Option<String>;
    fn span(&self, start: &str, reference: &str) -> Option<Span>;
    /// The chat's own snapshots, first to last.
    fn snapshots(&self, session_id: &str) -> Option<chat_changes::RecordedChange>;
    /// What the default branch holds now at the paths a snapshot change
    /// touched.
    fn kept(&self, change: &chat_changes::RecordedChange) -> Kept;
}

/// What became of a change the chat left in its folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kept {
    /// The default branch held exactly this content at some point since.
    Landed,
    /// It did, and now holds what was there before.
    Undone,
    No,
}

static OUTSIDE_CONTEXT: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?ix) https?:// | (?:^|[\s(\[])\#\d+\b | \[image[^\]]*\]
            | \b(?:issues?|prs?|pull\ requests?|tickets?)\s*\#?\d+\b
            | \b(?:this|that|these|those)\s+(?:issue|pr|pull\ request|ticket|video|screenshot|image|picture|link|thread|post)s?\b").ok()
});

static LOCAL_ADDRESS: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\S*").ok());

static PULL_REQUEST_SUBJECT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?:\(#(\d+)\)\s*$)|(?:^Merge pull request #(\d+) )").ok());

static COMMIT_PREFIX: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s*([A-Za-z]+)(?:\([^)]*\))?!?:").ok());

/// Whether the replay would be missing something the person had.
fn needs_outside_context(request: &Message) -> bool {
    let text = LOCAL_ADDRESS.as_ref().map_or(Cow::Borrowed(request.text.as_str()), |address| address.replace_all(&request.text, ""));
    request.has_attachments
        || text.trim().chars().count() < MIN_REQUEST_CHARS
        || OUTSIDE_CONTEXT.as_ref().is_none_or(|pointer| pointer.is_match(&text))
}

/// The kind of work, from the prefix its accepted change was titled with.
pub fn family(title: &str) -> BenchFamily {
    let prefix = COMMIT_PREFIX.as_ref().and_then(|prefix| prefix.captures(title)).map(|found| found[1].to_ascii_lowercase());
    match prefix.as_deref() {
        Some("feat" | "feature") => BenchFamily::Feature,
        Some("fix" | "bugfix" | "hotfix") => BenchFamily::Fix,
        Some("refactor" | "style") => BenchFamily::Refactor,
        Some("docs" | "doc") => BenchFamily::Docs,
        Some("test" | "tests") => BenchFamily::Tests,
        Some("perf") => BenchFamily::Performance,
        Some("chore" | "build" | "ci" | "deps") => BenchFamily::Chore,
        _ => BenchFamily::Other,
    }
}

/// The same chat and commits always make the same id.
pub fn task_id(session_id: &str, start: &str, reference: &str) -> String {
    let digest = Sha256::digest(format!("bench-task\0{session_id}\0{start}\0{reference}"));
    format!("bt_{}", &format!("{digest:x}")[..24])
}

/// A full object name, so nothing read from a row reaches Git as an option.
fn is_commit_name(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// The accepted change, before the chat's own words are attached.
struct Outcome {
    source: BenchOutcomeSource,
    pull_request: Option<u64>,
    title: String,
    start: String,
    reference: String,
    paths: Vec<String>,
    files: u32,
    accepted_at: DateTime<Utc>,
}

/// One chat's verdict. `repository` is where its commits live.
pub fn classify(chat: &Chat, repository: &str, history: &dyn History) -> Result<Task, BenchExclusion> {
    let landed: Vec<(&LinkedPullRequest, Landing)> =
        chat.pull_requests.iter().filter_map(|linked| Some((linked, history.landing(linked.number)?))).collect();
    let outcome = match landed.as_slice() {
        [(linked, landing)] => from_pull_request(chat, linked, landing, history)?,
        [] => match from_snapshots(chat, history)? {
            Some(outcome) => outcome,
            None if !chat.pull_requests.is_empty() && chat.pull_requests.iter().all(|linked| linked.closed) => {
                return Err(BenchExclusion::Abandoned)
            }
            None => return Err(BenchExclusion::NoOutcome),
        },
        _ => return Err(BenchExclusion::SeveralChanges),
    };
    // What was said after the change landed was about something else.
    let messages: Vec<&Message> =
        chat.messages.iter().filter(|message| message.at.is_none_or(|at| at <= outcome.accepted_at)).take(MAX_MESSAGES).collect();
    let request = messages.first().ok_or(BenchExclusion::NoStartState)?;
    if needs_outside_context(request) {
        return Err(BenchExclusion::NeedsOutsideContext);
    }
    Ok(Task {
        id: task_id(&chat.session_id, &outcome.start, &outcome.reference),
        session_id: chat.session_id.clone(),
        workspace_id: chat.workspace_id.clone(),
        repository: repository.to_owned(),
        title: chat.title.clone(),
        family: family(&outcome.title),
        source: outcome.source,
        pull_request: outcome.pull_request,
        start_commit: outcome.start,
        reference_commit: outcome.reference,
        reference_paths: outcome.paths,
        messages: messages
            .iter()
            .map(|message| crate::secret_interception::sanitize(&message.text.chars().take(MAX_MESSAGE_CHARS).collect::<String>()).text)
            .collect(),
        original: chat.model.clone(),
        original_usage: None,
        original_wall_ms: None,
        changed_files: outcome.files,
        accepted_at: Some(outcome.accepted_at.to_rfc3339()),
    })
}

/// The change as its merged pull request holds it.
fn from_pull_request(chat: &Chat, linked: &LinkedPullRequest, landing: &Landing, history: &dyn History) -> Result<Outcome, BenchExclusion> {
    if history.reverted(landing) {
        return Err(BenchExclusion::Reverted);
    }
    let recorded = chat.start_state.as_ref().filter(|state| is_commit_name(&state.head) && history.exists(&state.head));
    let (start, reference) = if is_commit_name(&linked.head) && history.exists(&linked.head) {
        let fork = history.fork_point(&linked.head, &landing.parent).ok_or(BenchExclusion::NoStartState)?;
        // A chat that joined a branch already under way starts where it
        // joined, not where the branch did.
        let joined = recorded
            .filter(|state| state.head != fork && history.is_ancestor(&fork, &state.head) && history.is_ancestor(&state.head, &linked.head))
            .map(|state| state.head.clone());
        (joined.unwrap_or(fork), linked.head.clone())
    } else if !landing.is_merge {
        // The branch is gone and Git dropped its commits. The squashed commit
        // holds the same change.
        (landing.parent.clone(), landing.commit.clone())
    } else {
        return Err(BenchExclusion::NoStartState);
    };
    // Uncommitted work under the first message may be part of the change, and
    // nothing recorded what it was.
    if recorded.is_some_and(|state| state.dirty && history.is_ancestor(&state.head, &reference)) {
        return Err(BenchExclusion::NoStartState);
    }
    let span = history.span(&start, &reference).ok_or(BenchExclusion::NoStartState)?;
    let began = chat.messages.first().and_then(|message| message.at);
    let written_before = reference == linked.head
        && began.zip(span.first_authored).is_some_and(|(began, authored)| authored < began - CLOCK_SLACK);
    if written_before {
        return Err(BenchExclusion::NoStartState);
    }
    if span.files.is_empty() {
        return Err(BenchExclusion::NoOutcome);
    }
    Ok(Outcome {
        source: BenchOutcomeSource::PullRequest,
        pull_request: Some(linked.number),
        title: if linked.title.trim().is_empty() { landing.subject.clone() } else { linked.title.clone() },
        start,
        reference,
        paths: Vec::new(),
        files: span.files.len() as u32,
        accepted_at: landing.at,
    })
}

/// The change as the chat's own snapshots hold it.
fn from_snapshots(chat: &Chat, history: &dyn History) -> Result<Option<Outcome>, BenchExclusion> {
    let Some(change) = history.snapshots(&chat.session_id) else { return Ok(None) };
    let Some(ended) = parse_time(&change.ended_at) else { return Ok(None) };
    if change.paths.is_empty() {
        return Ok(None);
    }
    match history.kept(&change) {
        Kept::Undone => return Err(BenchExclusion::Reverted),
        Kept::No if !chat.verified => return Ok(None),
        Kept::No | Kept::Landed => {}
    }
    Ok(Some(Outcome {
        source: BenchOutcomeSource::ChatSnapshots,
        pull_request: None,
        title: chat.title.clone(),
        start: change.start,
        reference: change.end,
        files: change.paths.len() as u32,
        paths: change.paths,
        accepted_at: ended,
    }))
}

fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text.trim()).ok().map(|at| at.with_timezone(&Utc))
}

/// Which chats to look at.
#[derive(Debug, Clone, Default)]
pub struct Scope {
    /// Chats of these workspaces. All of them when absent.
    pub workspaces: Option<Vec<String>>,
    pub sessions: Option<Vec<String>>,
}

/// A stored `user.message`.
pub fn message(payload: &Value, created_at: &str) -> Message {
    Message {
        text: payload.get("text").and_then(Value::as_str).unwrap_or_default().to_owned(),
        at: parse_time(created_at),
        has_attachments: ["/data/attachments", "/attachments"]
            .iter()
            .filter_map(|path| payload.pointer(path).and_then(Value::as_array))
            .any(|attachments| !attachments.is_empty()),
    }
}

pub fn start_state(payload: &Value) -> Option<StartState> {
    let state = payload.get("_bridgeRepoState")?;
    Some(StartState {
        head: state.get("head")?.as_str()?.to_owned(),
        dirty: state.get("status").and_then(Value::as_str) != Some("clean"),
    })
}

/// The chats a person had, newest first, without their messages: top-level, not incognito, and not
/// Bridge's own background sessions. The kinds are named, so a new internal
/// kind is left out until someone adds it here.
pub fn read_chats(db: &Connection, scope: &Scope) -> Result<Vec<Chat>, BridgeError> {
    let list = |values: &Option<Vec<String>>| values.as_ref().map(|values| serde_json::json!(values).to_string());
    let mut statement = db.prepare_cached(
        "SELECT s.id, s.workspace_id, COALESCE(NULLIF(s.title,''), s.label), w.path, s.cwd, p.path, s.harness, s.model
         FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id LEFT JOIN projects p ON p.id=w.project_id
         WHERE s.parent_session_id IS NULL AND s.kind IN ('direct','orchestrator') AND COALESCE(s.incognito,0)=0
           AND s.workspace_id IS NOT NULL
           AND (?1 IS NULL OR s.workspace_id IN (SELECT value FROM json_each(?1)))
           AND (?2 IS NULL OR s.id IN (SELECT value FROM json_each(?2)))
         ORDER BY COALESCE(s.listed_at, s.started_at) DESC, s.rowid DESC LIMIT ?3",
    )?;
    let mut chats = statement
        .query_map(params![list(&scope.workspaces), list(&scope.sessions), MAX_CHATS], |row| {
            let model: Option<String> = row.get(7)?;
            Ok(Chat {
                session_id: row.get(0)?,
                workspace_id: row.get(1)?,
                title: row.get(2)?,
                folders: [row.get::<_, Option<String>>(3)?, row.get(4)?, row.get(5)?].into_iter().flatten().collect(),
                model: model.map(|model| Ok::<_, rusqlite::Error>(BenchModel { harness: row.get(6)?, model })).transpose()?,
                messages: Vec::new(),
                start_state: None,
                pull_requests: Vec::new(),
                verified: false,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut linked = db.prepare_cached(
        "SELECT number, title, head_sha, snapshot FROM session_pull_requests
         WHERE session_id=?1 AND attribution<>?2 ORDER BY number",
    )?;
    let mut verified = db.prepare_cached("SELECT EXISTS(SELECT 1 FROM eval_attempts WHERE session_id=?1 AND status='verified')")?;
    for chat in &mut chats {
        chat.pull_requests = linked
            .query_map(params![chat.session_id, crate::session_prs::ATTRIBUTION_MANUAL], |row| {
                let snapshot: Option<String> = row.get(3)?;
                let state = snapshot.and_then(|text| serde_json::from_str::<Value>(&text).ok()).and_then(|view| view.get("state").cloned());
                Ok(LinkedPullRequest {
                    number: row.get(0)?,
                    title: row.get(1)?,
                    head: row.get(2)?,
                    closed: state.as_ref().and_then(Value::as_str) == Some("closed"),
                })
            })?
            .collect::<Result<_, _>>()?;
        chat.verified = verified.query_row(params![chat.session_id], |row| row.get(0))?;
    }
    Ok(chats)
}

/// Load the person's messages into `chats`. `+sequence` keeps SQLite on the
/// index by kind: ordering by the bare column walks every entry of the chat.
pub fn read_words(db: &Connection, chats: &mut [&mut Chat]) -> Result<(), BridgeError> {
    let mut words = db.prepare_cached(
        "SELECT payload, created_at FROM session_entries
         WHERE session_id=?1 AND kind='user.message' AND context_visibility IN ('eligible','visible') ORDER BY +sequence LIMIT ?2",
    )?;
    for chat in chats {
        chat.messages.clear();
        for row in words.query_map(params![chat.session_id, MAX_MESSAGES as i64], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
            let (payload, at) = row?;
            let Ok(payload) = serde_json::from_str::<Value>(&payload) else { continue };
            if chat.messages.is_empty() {
                chat.start_state = start_state(&payload);
            }
            chat.messages.push(message(&payload, &at));
        }
    }
    Ok(())
}

/// What the chat used until its change landed, for the estimate.
pub fn original_usage(db: &Connection, session_id: &str, until: Option<&str>) -> Result<Option<(OriginalUsage, Option<u64>)>, BridgeError> {
    let row: Option<(i64, i64, i64, i64, Option<i64>)> = db
        .query_row(
            "SELECT COALESCE(SUM(COALESCE(uncached_input_tokens, MAX(COALESCE(input_tokens,0)-COALESCE(cache_read_tokens,0)-COALESCE(cache_write_tokens,0),0))),0),
                    COALESCE(SUM(cache_read_tokens),0), COALESCE(SUM(cache_write_tokens),0), COALESCE(SUM(output_tokens),0), SUM(runtime_ms)
             FROM usage_ledger WHERE session_id=?1 AND (?2 IS NULL OR julianday(created_at)<=julianday(?2))",
            params![session_id, until],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        )
        .optional()?;
    let Some((input, cache_read, cache_write, output, wall)) = row else { return Ok(None) };
    let count = |value: i64| u64::try_from(value).unwrap_or(0);
    let usage = OriginalUsage { input: count(input), cache_read: count(cache_read), cache_write: count(cache_write), output: count(output) };
    Ok((usage.total() > 0).then(|| (usage, wall.map(count).filter(|wall| *wall > 0))))
}

/// What Git said about commits, kept between calls. A commit's content never
/// changes, so an answer stays true; what was missing is asked for again.
#[derive(Default)]
pub struct Memo {
    facts: Mutex<HashMap<(&'static str, String, String), Known>>,
    branches: Mutex<HashMap<PathBuf, Arc<Branch>>>,
}

#[derive(Clone)]
enum Known {
    Flag(bool),
    Commit(String),
    Span(Span),
    Change(Option<chat_changes::RecordedChange>),
    Kept(Kept),
}

const MAX_FACTS: usize = 50_000;

impl Memo {
    fn fact(&self, kind: &'static str, left: &str, right: &str, find: impl FnOnce() -> Option<Known>) -> Option<Known> {
        let key = (kind, left.to_owned(), right.to_owned());
        if let Some(known) = self.facts.lock().unwrap_or_else(PoisonError::into_inner).get(&key) {
            return Some(known.clone());
        }
        let found = find()?;
        let mut facts = self.facts.lock().unwrap_or_else(PoisonError::into_inner);
        if facts.len() >= MAX_FACTS {
            facts.clear();
        }
        facts.insert(key, found.clone());
        Some(found)
    }
}

/// The default branch, read once per tip.
struct Branch {
    tip: String,
    landings: HashMap<u64, Landing>,
    /// What each revert commit says, and when it was made.
    reverts: Vec<(DateTime<Utc>, String)>,
}

impl Branch {
    fn read(root: &Path, tip: String) -> Self {
        let log = |extra: &[&str], format: &str| -> String {
            let mut arguments = vec!["log", "-n", LANDING_HISTORY, "-z", format];
            arguments.extend(extra);
            arguments.extend([tip.as_str(), "--"]);
            git::run(root, arguments).unwrap_or_default()
        };
        let mut landings = HashMap::new();
        for entry in log(&["--first-parent"], "--format=%H%x1f%P%x1f%cI%x1f%s").split('\0') {
            let fields: Vec<&str> = entry.splitn(4, '\u{1f}').collect();
            let [commit, parents, at, subject] = fields[..] else { continue };
            let Some(found) = PULL_REQUEST_SUBJECT.as_ref().and_then(|pattern| pattern.captures(subject)) else { continue };
            let number = found.get(1).or_else(|| found.get(2)).and_then(|number| number.as_str().parse::<u64>().ok());
            let parents: Vec<&str> = parents.split_whitespace().collect();
            let (Some(number), Some(parent), Some(at)) = (number, parents.first(), parse_time(at)) else { continue };
            // Newest first, and a number lands once: keep the earliest, so a
            // later commit that cites the number does not take its place.
            landings.insert(
                number,
                Landing { commit: commit.to_owned(), parent: (*parent).to_owned(), is_merge: parents.len() > 1, at, subject: subject.to_owned() },
            );
        }
        let reverts = log(&["-i", "--grep=^revert", "--grep=this reverts commit"], "--format=%cI%x1f%B")
            .split('\0')
            .filter_map(|entry| entry.split_once('\u{1f}'))
            .filter_map(|(at, body)| Some((parse_time(at)?, body.to_owned())))
            .collect();
        Self { tip, landings, reverts }
    }
}

/// One repository.
struct GitHistory<'a> {
    root: PathBuf,
    memo: &'a Memo,
    branch: Option<Arc<Branch>>,
    recorded: HashMap<String, String>,
}

impl<'a> GitHistory<'a> {
    fn read(root: PathBuf, memo: &'a Memo) -> Self {
        let tip = git::default_branch_ref(&root).and_then(|branch| git::resolve_commit(&root, &branch).ok());
        let branch = tip.map(|tip| {
            let known = memo.branches.lock().unwrap_or_else(PoisonError::into_inner).get(&root).filter(|branch| branch.tip == tip).cloned();
            known.unwrap_or_else(|| {
                let branch = Arc::new(Branch::read(&root, tip));
                memo.branches.lock().unwrap_or_else(PoisonError::into_inner).insert(root.clone(), branch.clone());
                branch
            })
        });
        let recorded = chat_changes::recorded_chats(&root);
        Self { root, memo, branch, recorded }
    }

    /// Path to object name at a tree-ish, for the paths that exist there.
    fn objects(&self, tree: &str, paths: &[String]) -> Option<HashMap<String, String>> {
        let mut command = git::git_command(&self.root);
        command.env("GIT_LITERAL_PATHSPECS", "1").args(["ls-tree", "-r", "-z", tree, "--"]).args(paths);
        let output = git::command_output_deadline(&mut command, std::time::Duration::from_secs(20)).ok()?;
        output.status.success().then(|| {
            String::from_utf8_lossy(&output.stdout)
                .split('\0')
                .filter_map(|line| line.split_once('\t'))
                .filter_map(|(head, path)| Some((path.to_owned(), head.split_whitespace().nth(2)?.to_owned())))
                .collect()
        })
    }

    fn find_kept(&self, change: &chat_changes::RecordedChange, tip: &str) -> Option<Kept> {
        let at = |tree: &str| self.objects(tree, &change.paths);
        let (before, after, now) = (at(&change.start)?, at(&change.end)?, at(tip)?);
        let changed: Vec<&String> = change.paths.iter().filter(|path| before.get(*path) != after.get(*path)).collect();
        if changed.is_empty() {
            return Some(Kept::No);
        }
        let landed = changed.iter().all(|path| {
            let wanted = after.get(*path);
            now.get(*path) == wanted
                || wanted.is_some_and(|object| {
                    let since = format!("--since={}", change.ended_at);
                    git::run(&self.root, ["log", "-1", "--format=%H", &since, &format!("--find-object={object}"), tip, "--", path])
                        .is_ok_and(|found| !found.trim().is_empty())
                })
        });
        Some(match landed {
            false => Kept::No,
            true if changed.iter().all(|path| now.get(*path) == before.get(*path)) => Kept::Undone,
            true => Kept::Landed,
        })
    }
}

impl History for GitHistory<'_> {
    fn landing(&self, pull_request: u64) -> Option<Landing> {
        self.branch.as_ref()?.landings.get(&pull_request).cloned()
    }

    fn reverted(&self, landing: &Landing) -> bool {
        let subject = format!("revert \"{}\"", landing.subject.to_lowercase());
        self.branch.iter().flat_map(|branch| &branch.reverts).any(|(at, body)| {
            *at >= landing.at
                && *at - landing.at <= REVERT_WINDOW
                && (body.contains(&landing.commit) || body.to_lowercase().starts_with(&subject))
        })
    }

    fn exists(&self, commit: &str) -> bool {
        is_commit_name(commit)
            && self
                .memo
                .fact("exists", commit, "", || {
                    git::run(&self.root, ["cat-file", "-e", &format!("{commit}^{{commit}}")]).ok().map(|_| Known::Flag(true))
                })
                .is_some()
    }

    fn is_ancestor(&self, ancestor: &str, descendant: &str) -> bool {
        let known = self.memo.fact("ancestor", ancestor, descendant, || git::is_ancestor(&self.root, ancestor, descendant).ok().map(Known::Flag));
        matches!(known, Some(Known::Flag(true)))
    }

    fn fork_point(&self, left: &str, right: &str) -> Option<String> {
        let known = self.memo.fact("fork", left, right, || {
            git::merge_base(&self.root, left, right).ok().filter(|commit| is_commit_name(commit)).map(Known::Commit)
        });
        match known {
            Some(Known::Commit(commit)) => Some(commit),
            _ => None,
        }
    }

    fn span(&self, start: &str, reference: &str) -> Option<Span> {
        let known = self.memo.fact("span", start, reference, || {
            let files = git::run(&self.root, ["diff", "--name-only", "-z", "--no-ext-diff", start, reference, "--"]).ok()?;
            let authored = git::run(&self.root, ["log", "--format=%aI", &format!("{start}..{reference}"), "--"]).ok()?;
            Some(Known::Span(Span {
                files: files.split('\0').filter(|path| !path.is_empty()).map(str::to_owned).collect(),
                first_authored: authored.lines().filter_map(parse_time).min(),
            }))
        });
        match known {
            Some(Known::Span(span)) => Some(span),
            _ => None,
        }
    }

    fn snapshots(&self, session_id: &str) -> Option<chat_changes::RecordedChange> {
        let tip = chat_changes::recorded_tip(&self.recorded, session_id)?;
        let known = self.memo.fact("snapshots", tip, "", || chat_changes::recorded_change(&self.root, session_id).ok().map(Known::Change));
        match known {
            Some(Known::Change(change)) => change,
            _ => None,
        }
    }

    fn kept(&self, change: &chat_changes::RecordedChange) -> Kept {
        let Some(branch) = self.branch.as_ref().filter(|_| change.paths.len() <= MAX_SNAPSHOT_PATHS) else { return Kept::No };
        match self.memo.fact("kept", &change.end, &branch.tip, || self.find_kept(change, &branch.tip).map(Known::Kept)) {
            Some(Known::Kept(kept)) => kept,
            _ => Kept::No,
        }
    }
}

/// Tasks and the chats left out, both newest first.
#[derive(Debug, Default)]
pub struct Mined {
    pub tasks: Vec<Task>,
    pub excluded: Vec<BenchExcludedChat>,
}

/// The repositories of a list of chats, each indexed once. Runs Git, so never
/// under the database lock.
pub struct Miner<'a> {
    homes: Vec<Option<PathBuf>>,
    repositories: HashMap<PathBuf, GitHistory<'a>>,
}

impl<'a> Miner<'a> {
    pub fn open(chats: &[Chat], memo: &'a Memo) -> Self {
        let mut roots: HashMap<&str, Option<PathBuf>> = HashMap::new();
        let mut repositories: HashMap<PathBuf, GitHistory<'a>> = HashMap::new();
        let homes = chats
            .iter()
            .map(|chat| {
                let root = chat.folders.iter().find_map(|folder| {
                    roots
                        .entry(folder)
                        .or_insert_with(|| Path::new(folder).is_dir().then(|| git::main_worktree_root(Path::new(folder))).flatten())
                        .clone()
                })?;
                repositories.entry(root.clone()).or_insert_with(|| GitHistory::read(root.clone(), memo));
                Some(root)
            })
            .collect();
        Self { homes, repositories }
    }

    fn history(&self, index: usize) -> Option<&GitHistory<'a>> {
        self.repositories.get(self.homes.get(index)?.as_ref()?)
    }

    /// Whether the chat's work may have landed, so its messages matter.
    pub fn needs_words(&self, index: usize, chat: &Chat) -> bool {
        self.history(index).is_some_and(|history| {
            chat.pull_requests.iter().any(|linked| history.landing(linked.number).is_some())
                || chat_changes::recorded_tip(&history.recorded, &chat.session_id).is_some()
        })
    }

    /// Decide every chat. `chats` is the list [`Miner::open`] was given, with
    /// the messages [`Miner::needs_words`] asked for.
    pub fn mine(&self, chats: &[Chat]) -> Mined {
        let judged = |index: usize| -> Result<Task, BenchExclusion> {
            let history = self.history(index).ok_or(BenchExclusion::NonGit)?;
            classify(&chats[index], &history.root.to_string_lossy(), history)
        };
        let next = std::sync::atomic::AtomicUsize::new(0);
        let found = Mutex::new(Vec::with_capacity(chats.len()));
        std::thread::scope(|scope| {
            for _ in 0..GIT_THREADS.min(chats.len()) {
                scope.spawn(|| loop {
                    let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if index >= chats.len() {
                        break;
                    }
                    let result = judged(index);
                    found.lock().unwrap_or_else(PoisonError::into_inner).push((index, result));
                });
            }
        });
        let mut found = found.into_inner().unwrap_or_else(PoisonError::into_inner);
        found.sort_unstable_by_key(|(index, _)| *index);
        collect(chats, found.into_iter().map(|(_, result)| result))
    }
}

/// Two chats can hold one change: one wrote it, another joined later. The
/// oldest keeps it.
fn collect(chats: &[Chat], results: impl Iterator<Item = Result<Task, BenchExclusion>>) -> Mined {
    let mut mined = Mined::default();
    let mut owner: HashMap<(String, String), usize> = HashMap::new();
    let leave_out = |title: &str, session: &str, reason| BenchExcludedChat { session_id: session.to_owned(), title: title.to_owned(), reason };
    for (chat, result) in chats.iter().zip(results) {
        match result {
            Err(reason) => mined.excluded.push(leave_out(&chat.title, &chat.session_id, reason)),
            Ok(task) => {
                let change = (task.repository.clone(), task.reference_commit.clone());
                // Newest first, so this chat is older than the one it replaces.
                if let Some(index) = owner.get(&change) {
                    let newer = std::mem::replace(&mut mined.tasks[*index], task);
                    mined.excluded.push(leave_out(&newer.title, &newer.session_id, BenchExclusion::NoStartState));
                } else {
                    owner.insert(change, mined.tasks.len());
                    mined.tasks.push(task);
                }
            }
        }
    }
    mined
}

#[cfg(test)]
#[path = "mining_tests.rs"]
mod tests;
