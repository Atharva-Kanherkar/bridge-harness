//! Grouping: trails that make themselves, for a person who asked for it.
//!
//! Off until chosen (sidebar, **Group by: Trail**). When on, chats that a pull
//! request, an issue or a fork already ties together become one trail, and a
//! chat tied to an open trail joins it. Nothing here asks a model; `place`
//! handles the chats these links say nothing about.
//!
//! A chat's keys are the pull requests attached to it and the pull requests
//! and issues its first message names. The first message is what a chat is
//! about; later ones wander. A first message naming more real records than
//! [`MAX_SUBJECT_LINKS`] is a list, not a subject, so it gives no key.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

use bridge_protocol::messages::{TrailAddedBy, TrailMemberAdded, TrailMemberKind, TrailMemberRef};
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::store;
use crate::{session_titles, BridgeError};

pub const MAX_SUBJECT_LINKS: usize = 3;
/// Chats older than this never start or join a trail on their own.
pub const WINDOW_DAYS: i64 = 30;
const SETTING_KIND: &str = "trail_grouping";
const SETTING_ID: &str = "global";

pub fn install_store(db: &Connection) -> Result<(), BridgeError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS trail_separations (
            left_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            right_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
            separated_at TEXT NOT NULL,
            PRIMARY KEY (left_session_id, right_session_id)
        );
        CREATE TABLE IF NOT EXISTS trail_suggestions (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            trail_id TEXT REFERENCES trails(id) ON DELETE CASCADE,
            with_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            created_at TEXT NOT NULL,
            CHECK ((trail_id IS NULL) <> (with_session_id IS NULL))
        );
        CREATE TABLE IF NOT EXISTS trail_placements (
            session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
            outcome TEXT NOT NULL CHECK (outcome IN ('joined','asked','none','failed')),
            attempts INTEGER NOT NULL DEFAULT 1,
            harness TEXT,
            model TEXT,
            tokens INTEGER NOT NULL DEFAULT 0,
            spend_microusd INTEGER NOT NULL DEFAULT 0,
            read_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trail_placements_read ON trail_placements(read_at);",
    )?;
    Ok(())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Setting {
    pub enabled: bool,
    /// When it was last turned on. Chats started before then are placed
    /// without a notice each.
    pub enabled_at: Option<String>,
}

/// The saved choice. No row, or one that cannot be read, is off.
pub fn setting(db: &Connection) -> Result<Setting, BridgeError> {
    let payload: Option<String> = db
        .query_row("SELECT payload FROM configuration_entries WHERE kind=?1 AND id=?2", params![SETTING_KIND, SETTING_ID], |row| row.get(0))
        .optional()?;
    Ok(payload.and_then(|payload| serde_json::from_str(&payload).ok()).unwrap_or_default())
}

pub fn set_enabled(db: &Connection, enabled: bool, now: &str) -> Result<Setting, BridgeError> {
    let before = setting(db)?;
    if before.enabled == enabled {
        return Ok(before);
    }
    let after = Setting { enabled, enabled_at: enabled.then(|| now.to_owned()) };
    let payload = serde_json::to_string(&after).map_err(|error| BridgeError::Invalid(error.to_string()))?;
    db.execute(
        "INSERT INTO configuration_entries(kind,id,payload,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?4) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        params![SETTING_KIND, SETTING_ID, payload, now],
    )?;
    Ok(after)
}

static LINK: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)https?://([a-z0-9.-]+\.[a-z]{2,})/([\w.-]+)/([\w.-]+)/(?:pull|issues)/(\d{1,9})").ok()
});
static SHORT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?:^|[^\w./-])([A-Za-z0-9][\w.-]*)/([\w.-]+)#(\d{1,9})\b").ok());
static BARE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?:^|[^\w/&#])#(\d{1,9})\b").ok());

fn found<'a>(pattern: &'static Option<Regex>, text: &'a str) -> impl Iterator<Item = regex::Captures<'a>> {
    pattern.iter().flat_map(move |pattern| pattern.captures_iter(text))
}

/// A pull request or an issue: GitHub numbers them together, so one key
/// covers both.
fn key(host: &str, owner: &str, name: &str, number: &str) -> String {
    format!("{host}/{owner}/{name}#{}", number.trim_start_matches('0')).to_lowercase()
}

fn url_key(url: &str) -> Option<String> {
    found(&LINK, url).next().map(|link| key(&link[1], &link[2], &link[3], &link[4]))
}

/// What a chat's first message says, and the records it names.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Subject {
    pub text: String,
    links: BTreeSet<String>,
    /// `#123` with no repository beside it.
    bare: BTreeSet<String>,
}

impl Subject {
    fn names_a_record(&self) -> bool {
        !self.links.is_empty() || !self.bare.is_empty()
    }
}

pub fn subject(text: &str) -> Subject {
    let mut links: BTreeSet<String> = found(&LINK, text).map(|link| key(&link[1], &link[2], &link[3], &link[4])).collect();
    links.extend(found(&SHORT, text).map(|link| key("github.com", &link[1], &link[2], &link[3])));
    let bare: BTreeSet<String> = found(&BARE, text).map(|number| number[1].trim_start_matches('0').to_owned()).filter(|number| !number.is_empty()).collect();
    if links.len() > MAX_SUBJECT_LINKS {
        return Subject { text: text.to_owned(), ..Subject::default() };
    }
    Subject { text: text.to_owned(), links, bare }
}

/// The records a first message is about, once it is known which of its bare
/// numbers are real. A list of real records is no subject. A run of numbers of
/// which only some are real is a backtrace or a numbered list: they count for
/// nothing, and the links beside them still do.
fn records(said: &Subject, repository: Option<&str>, known: &HashSet<String>) -> BTreeSet<String> {
    let mut keys = said.links.clone();
    let real: Vec<String> = repository
        .map(|repository| said.bare.iter().map(|number| format!("{repository}#{number}")).filter(|key| known.contains(key)).collect())
        .unwrap_or_default();
    if keys.len() + real.len() > MAX_SUBJECT_LINKS {
        return BTreeSet::new();
    }
    if said.bare.len() <= MAX_SUBJECT_LINKS {
        keys.extend(real);
    }
    keys
}

/// The most of a first message kept once its links are read.
const KEPT_CHARS: usize = 2_000;

/// First messages already read. One never changes once it says something, so
/// the maintenance loop keeps this across passes, for the chats a pass still
/// looks at.
#[derive(Debug, Default)]
pub struct Subjects(HashMap<String, Subject>);

impl Subjects {
    pub fn read(&mut self, db: &Connection, session_id: &str) -> Result<Option<Subject>, BridgeError> {
        if let Some(known) = self.0.get(session_id) {
            return Ok(Some(known.clone()));
        }
        // A lone number is too short to name a chat, and says exactly what it is about.
        let says = |text: &str| !session_titles::is_low_signal(text) || subject(text).names_a_record();
        let Some(text) = session_titles::first_message(db, session_id, says)? else { return Ok(None) };
        let mut read = subject(&text);
        read.text = read.text.chars().take(KEPT_CHARS).collect();
        self.0.insert(session_id.to_owned(), read.clone());
        Ok(Some(read))
    }

    /// Forget every chat that is not one of these.
    pub fn keep(&mut self, chats: &HashSet<&str>) {
        self.0.retain(|id, _| chats.contains(id.as_str()));
    }
}

/// A chat a person started and still lists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chat {
    pub id: String,
    pub title: String,
    pub workspace_id: Option<String>,
    /// The project its workspace belongs to; every worktree of a repository
    /// is one project.
    pub project: Option<String>,
    pub harness: String,
    pub model: Option<String>,
    pub fork_parent: Option<String>,
    pub started: String,
}

const CHATS: &str = "SELECT s.id, COALESCE(NULLIF(trim(s.title),''),s.label), s.workspace_id, COALESCE(w.project_id,s.workspace_id), s.harness, s.model,
        s.fork_parent_session_id, COALESCE(s.listed_at,s.started_at,'')
     FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id
     WHERE s.parent_session_id IS NULL AND s.kind IN ('direct','orchestrator') AND COALESCE(s.incognito,0)=0 AND s.archived_at IS NULL";

fn read_chat(row: &rusqlite::Row<'_>) -> rusqlite::Result<Chat> {
    Ok(Chat {
        id: row.get(0)?,
        title: row.get(1)?,
        workspace_id: row.get(2)?,
        project: row.get(3)?,
        harness: row.get(4)?,
        model: row.get(5)?,
        fork_parent: row.get(6)?,
        started: row.get(7)?,
    })
}

/// Every chat grouping may touch, oldest first: top level, started by a
/// person, not archived, not incognito.
pub fn chats(db: &Connection, since: DateTime<Utc>) -> Result<Vec<Chat>, BridgeError> {
    let mut statement = db.prepare(&format!("{CHATS} AND COALESCE(s.listed_at,s.started_at)>=?1 ORDER BY COALESCE(s.listed_at,s.started_at), s.id"))?;
    let rows = statement.query_map(params![since.format("%Y-%m-%dT%H:%M:%S").to_string()], read_chat)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub(super) fn chat(db: &Connection, id: &str) -> Result<Option<Chat>, BridgeError> {
    Ok(db.query_row(&format!("{CHATS} AND s.id=?1"), params![id], read_chat).optional()?)
}

pub(super) fn session(id: &str) -> TrailMemberRef {
    TrailMemberRef { kind: TrailMemberKind::Session, reference: id.to_owned() }
}

/// Every chat that sits on a trail, open or archived, and which.
pub(super) fn placed(db: &Connection) -> Result<HashMap<String, String>, BridgeError> {
    let mut statement = db.prepare("SELECT ref, trail_id FROM trail_members WHERE kind='session'")?;
    let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
    Ok(rows)
}

/// Pairs of chats a person said are not one piece of work.
#[derive(Debug, Default)]
pub struct Apart(HashSet<(String, String)>);

fn ordered<'a>(left: &'a str, right: &'a str) -> (&'a str, &'a str) {
    if left <= right { (left, right) } else { (right, left) }
}

impl Apart {
    pub fn read(db: &Connection) -> Result<Self, BridgeError> {
        let mut statement = db.prepare("SELECT left_session_id, right_session_id FROM trail_separations")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
        Ok(Self(rows))
    }

    pub fn holds(&self, left: &str, right: &str) -> bool {
        let (left, right) = ordered(left, right);
        !self.0.is_empty() && self.0.contains(&(left.to_owned(), right.to_owned()))
    }
}

pub fn separate(db: &Connection, left: &str, right: &str, now: &str) -> Result<(), BridgeError> {
    if left != right {
        let (left, right) = ordered(left, right);
        db.execute(
            "INSERT OR REPLACE INTO trail_separations(left_session_id,right_session_id,separated_at)
             SELECT ?1,?2,?3 WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?1) AND EXISTS(SELECT 1 FROM sessions WHERE id=?2)",
            params![left, right, now],
        )?;
    }
    Ok(())
}

/// Whether the person said this record does not belong on that trail: it was
/// taken off, or it is a chat separated from one that is there.
pub(super) fn kept_off(db: &Connection, apart: &Apart, trail_id: &str, member: &TrailMemberRef) -> Result<bool, BridgeError> {
    if store::is_dismissed(db, trail_id, member)? {
        return Ok(true);
    }
    if member.kind != TrailMemberKind::Session || apart.0.is_empty() {
        return Ok(false);
    }
    Ok(store::members(db, trail_id)?.iter().any(|other| other.kind == TrailMemberKind::Session && apart.holds(&other.reference, &member.reference)))
}

/// A chat on no trail, and what ties it to others.
#[derive(Debug, Clone)]
pub struct Loose {
    pub id: String,
    pub keys: BTreeSet<String>,
}

/// An open trail as grouping sees it.
#[derive(Debug, Clone, Default)]
pub struct Open {
    pub id: String,
    pub keys: BTreeSet<String>,
    pub chats: Vec<String>,
    /// Chats a person took off it.
    pub refused: HashSet<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// Chat, then the trail it joins.
    pub joins: Vec<(String, String)>,
    /// Chats that become one trail, oldest first.
    pub forms: Vec<Vec<String>>,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.joins.is_empty() && self.forms.is_empty()
    }
}

/// What the keys say. A chat tied to one open trail joins it; one tied to
/// several joins none and starts none, because either would be a guess. A chat
/// kept off the one trail it is tied to may still start one, by what it does
/// not share with that trail.
pub fn plan(loose: &[Loose], open: &[Open], apart: &Apart) -> Plan {
    let mut trails = open.to_vec();
    let mut out = Plan::default();
    let mut joined = vec![false; loose.len()];
    // A chat that joins brings its own keys, which may tie the next one.
    loop {
        let mut moved = false;
        for (index, chat) in loose.iter().enumerate() {
            if joined[index] {
                continue;
            }
            let hits: Vec<usize> = (0..trails.len()).filter(|&at| !trails[at].keys.is_disjoint(&chat.keys)).collect();
            let [at] = hits[..] else { continue };
            let trail = &mut trails[at];
            if trail.refused.contains(&chat.id) || trail.chats.iter().any(|other| apart.holds(other, &chat.id)) {
                continue;
            }
            trail.keys.extend(chat.keys.iter().cloned());
            trail.chats.push(chat.id.clone());
            out.joins.push((chat.id.clone(), trail.id.clone()));
            joined[index] = true;
            moved = true;
        }
        if !moved {
            break;
        }
    }

    let mut groups: Vec<(Vec<usize>, BTreeSet<&str>)> = Vec::new();
    for (index, chat) in loose.iter().enumerate() {
        if joined[index] {
            continue;
        }
        let hits: Vec<&Open> = trails.iter().filter(|trail| !trail.keys.is_disjoint(&chat.keys)).collect();
        if hits.len() > 1 {
            continue;
        }
        let mut members = vec![index];
        let mut keys: BTreeSet<&str> = chat.keys.iter().filter(|key| !hits.iter().any(|trail| trail.keys.contains(*key))).map(String::as_str).collect();
        if keys.is_empty() {
            continue;
        }
        let own = keys.clone();
        let mut kept = Vec::with_capacity(groups.len() + 1);
        for (others, other_keys) in groups {
            let one_work = !other_keys.is_disjoint(&own)
                && others.iter().all(|&left| members.iter().all(|&right| !apart.holds(&loose[left].id, &loose[right].id)));
            if one_work {
                members.extend(others);
                keys.extend(other_keys);
            } else {
                kept.push((others, other_keys));
            }
        }
        kept.push((members, keys));
        groups = kept;
    }
    let mut forms: Vec<Vec<usize>> = groups.into_iter().map(|(members, _)| members).filter(|members| members.len() > 1).collect();
    for members in &mut forms {
        members.sort_unstable();
    }
    forms.sort_unstable();
    out.forms = forms.into_iter().map(|members| members.into_iter().map(|index| loose[index].id.clone()).collect()).collect();
    out
}

/// Read what [`plan`] needs and run it. Reads only.
pub fn prepare(db: &Connection, subjects: &mut Subjects, now: DateTime<Utc>) -> Result<Plan, BridgeError> {
    let chats = chats(db, now - Duration::days(WINDOW_DAYS))?;
    let mut attached: HashMap<String, BTreeSet<String>> = HashMap::new();
    let mut repositories: HashMap<String, HashMap<String, usize>> = HashMap::new();
    let mut known: HashSet<String> = HashSet::new();
    {
        let mut statement = db.prepare(
            "SELECT p.session_id, COALESCE(w.project_id,p.workspace_id), p.repo_host, p.repo_owner, p.repo_name, p.number
             FROM session_pull_requests p LEFT JOIN workspaces w ON w.id=p.workspace_id",
        )?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let (session_id, project): (String, String) = (row.get(0)?, row.get(1)?);
            let (host, owner, name): (String, String, String) = (row.get(2)?, row.get(3)?, row.get(4)?);
            let pull = key(&host, &owner, &name, &row.get::<_, i64>(5)?.to_string());
            *repositories.entry(project).or_default().entry(format!("{host}/{owner}/{name}").to_lowercase()).or_default() += 1;
            known.insert(pull.clone());
            attached.entry(session_id).or_default().insert(pull);
        }
    }
    let placed = placed(db)?;
    let rows = store::list(db, false)?;
    let mut open: Vec<Open> = Vec::with_capacity(rows.len());
    for trail in rows {
        let mut entry = Open { id: trail.id, ..Open::default() };
        for member in store::members(db, &entry.id)? {
            match member.kind {
                TrailMemberKind::Session => entry.chats.push(member.reference),
                TrailMemberKind::PullRequest | TrailMemberKind::Issue => entry.keys.extend(url_key(&member.reference)),
                TrailMemberKind::Note | TrailMemberKind::Outgoing => {}
            }
        }
        let mut statement = db.prepare("SELECT ref FROM trail_dismissals WHERE trail_id=?1 AND kind='session'")?;
        entry.refused = statement.query_map(params![entry.id], |row| row.get(0))?.collect::<Result<_, _>>()?;
        known.extend(entry.keys.iter().cloned());
        open.push(entry);
    }
    let mut said: HashMap<String, Subject> = HashMap::new();
    for id in chats.iter().map(|chat| &chat.id).chain(open.iter().flat_map(|trail| &trail.chats)) {
        if let Some(read) = subjects.read(db, id)? {
            known.extend(read.links.iter().cloned());
            said.insert(id.clone(), read);
        }
    }
    subjects.keep(&said.keys().map(String::as_str).collect());
    // The project's repository is the one most of its pull requests are in.
    let home: HashMap<&str, &str> = repositories
        .iter()
        .filter_map(|(project, counts)| {
            let (repository, _) = counts.iter().max_by(|left, right| left.1.cmp(right.1).then_with(|| right.0.cmp(left.0)))?;
            Some((project.as_str(), repository.as_str()))
        })
        .collect();
    let keys_of = |id: &str, project: Option<&str>, fork_parent: Option<&str>| -> BTreeSet<String> {
        let mut keys = attached.get(id).cloned().unwrap_or_default();
        if let Some(said) = said.get(id) {
            keys.extend(records(said, project.and_then(|project| home.get(project)).copied(), &known));
        }
        keys.insert(format!("chat:{id}"));
        keys.extend(fork_parent.map(|parent| format!("chat:{parent}")));
        keys
    };
    for trail in &mut open {
        for id in trail.chats.clone() {
            let (project, fork_parent): (Option<String>, Option<String>) = db
                .query_row(
                    "SELECT COALESCE(w.project_id,s.workspace_id), s.fork_parent_session_id FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id WHERE s.id=?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?
                .unwrap_or_default();
            trail.keys.extend(keys_of(&id, project.as_deref(), fork_parent.as_deref()));
        }
    }
    let loose: Vec<Loose> = chats
        .iter()
        .filter(|chat| !placed.contains_key(&chat.id))
        .map(|chat| Loose { id: chat.id.clone(), keys: keys_of(&chat.id, chat.project.as_deref(), chat.fork_parent.as_deref()) })
        .collect();
    Ok(plan(&loose, &open, &Apart::read(db)?))
}

static COMMIT_PREFIX: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^[a-z]+(?:\([^)]*\))?!?:\s*").ok());

/// Words a title uses to say what is done to a numbered record.
const AROUND_A_NUMBER: [&str; 22] = [
    "adversarial", "adversarially", "conflict", "conflicts", "epic", "fix", "fixes", "for", "issue", "merge", "of", "pr", "pull", "re-review",
    "regression", "request", "resolve", "review", "reviewing", "security", "the", "verification",
];

/// Whether a chat's title says what the work is, not only which number:
/// a repository name and a number do not. Up to two words before the number are
/// read as a repository's name.
fn names_the_work(title: &str) -> bool {
    if session_titles::needs_title(Some(title)) {
        return false;
    }
    let words: Vec<String> = title.split_whitespace().map(str::to_lowercase).collect();
    let number = words.iter().position(|word| {
        let digits = word.trim_start_matches('#');
        !digits.is_empty() && digits.chars().all(|letter| letter.is_ascii_digit())
    });
    let Some(number) = number else { return true };
    let marked = words[number].starts_with('#') || words[..number].last().is_some_and(|word| matches!(word.as_str(), "pr" | "issue" | "request" | "epic"));
    let other = |words: &[String]| words.iter().filter(|word| !AROUND_A_NUMBER.contains(&word.as_str())).count();
    !marked || other(&words[number + 1..]) > 0 || other(&words[..number]) > 2
}

fn clipped(title: &str) -> String {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    title.chars().take(bridge_protocol::messages::MAX_TRAIL_TITLE_CHARS).collect::<String>().trim_end().to_owned()
}

/// What to call the trail these chats become: the chat that opened a pull
/// request, then any chat whose title names the work, then a pull request's
/// own title.
pub fn title_for(db: &Connection, chats: &[&Chat]) -> Result<String, BridgeError> {
    let mut pull_title: Option<String> = None;
    let mut builder: Option<&str> = None;
    for chat in chats {
        let found: Option<String> = db
            .query_row("SELECT title FROM session_pull_requests WHERE session_id=?1 ORDER BY created_at, number LIMIT 1", params![chat.id], |row| row.get(0))
            .optional()?;
        if let Some(found) = found {
            if names_the_work(&chat.title) {
                builder.get_or_insert(&chat.title);
            }
            pull_title.get_or_insert(found);
        }
    }
    let named = builder.or_else(|| chats.iter().map(|chat| chat.title.as_str()).find(|title| names_the_work(title)));
    let title = match (named, pull_title) {
        (Some(title), _) => clipped(title),
        (None, Some(pull)) => {
            let plain = COMMIT_PREFIX.as_ref().map_or_else(|| pull.clone(), |prefix| prefix.replace(&pull, "").into_owned());
            let mut letters = plain.chars();
            clipped(&letters.next().map(|first| first.to_uppercase().chain(letters).collect::<String>()).unwrap_or_default())
        }
        (None, None) => chats.first().map(|chat| clipped(&chat.title)).unwrap_or_default(),
    };
    Ok(if title.is_empty() { "Untitled work".into() } else { title })
}

fn announced(trail: &store::TrailRow, chat: &Chat, new_trail: bool) -> TrailMemberAdded {
    TrailMemberAdded {
        trail_id: trail.id.clone(),
        trail_title: trail.title.clone(),
        member: session(&chat.id),
        label: format!("Chat “{}”", chat.title),
        new_trail,
    }
}

/// Put a chat on an open trail, unless it found a place since, or the person
/// said it does not belong there and nobody but them is putting it back.
pub fn join(db: &Connection, chat_id: &str, trail_id: &str, by: TrailAddedBy, now: &str) -> Result<Option<TrailMemberAdded>, BridgeError> {
    let member = session(chat_id);
    let Some(trail) = store::get(db, trail_id)?.filter(|trail| trail.archived_at.is_none()) else { return Ok(None) };
    let Some(chat) = chat(db, chat_id)? else { return Ok(None) };
    if store::trail_of(db, &member)?.is_some() || (by == TrailAddedBy::Auto && kept_off(db, &Apart::read(db)?, trail_id, &member)?) {
        return Ok(None);
    }
    Ok(store::add_member(db, trail_id, &member, by, now)?.then(|| announced(&trail, &chat, false)))
}

/// Make a trail of chats that are still on none. Fewer than two is no trail,
/// and neither are chats the person separated, unless they make it.
pub fn form(db: &Connection, ids: &[String], title: Option<&str>, by: TrailAddedBy, now: &str) -> Result<Vec<TrailMemberAdded>, BridgeError> {
    let mut free: Vec<Chat> = Vec::with_capacity(ids.len());
    for id in ids {
        if !free.iter().any(|chat| chat.id == *id) && store::trail_of(db, &session(id))?.is_none() {
            free.extend(chat(db, id)?);
        }
    }
    if free.len() < 2 {
        return Ok(Vec::new());
    }
    if by == TrailAddedBy::Auto {
        let apart = Apart::read(db)?;
        if free.iter().enumerate().any(|(index, left)| free[index + 1..].iter().any(|right| apart.holds(&left.id, &right.id))) {
            return Ok(Vec::new());
        }
    }
    let refs: Vec<&Chat> = free.iter().collect();
    let title = match title {
        Some(title) => title.to_owned(),
        None => title_for(db, &refs)?,
    };
    let workspace = free.iter().find_map(|chat| chat.workspace_id.as_deref());
    // A read batch is already one transaction.
    let transaction = if db.is_autocommit() { Some(db.unchecked_transaction()?) } else { None };
    let trail = store::create(db, &title, workspace, now)?;
    for chat in &free {
        store::add_member(db, &trail.id, &session(&chat.id), by, now)?;
    }
    if let Some(transaction) = transaction {
        transaction.commit()?;
    }
    Ok(free.iter().map(|chat| announced(&trail, chat, true)).collect())
}

/// Carry a plan out. Every step checks again, because the plan was read
/// before the lock was taken.
pub fn apply(db: &Connection, plan: &Plan, now: &str) -> Result<Vec<TrailMemberAdded>, BridgeError> {
    let mut added = Vec::new();
    for (chat, trail) in &plan.joins {
        added.extend(join(db, chat, trail, TrailAddedBy::Auto, now)?);
    }
    for ids in &plan.forms {
        added.extend(form(db, ids, None, TrailAddedBy::Auto, now)?);
    }
    Ok(added)
}

/// Undo a trail: its chats go back to being loose and are never grouped with
/// each other again. A worker is not separated: it goes where the chat it works
/// for goes. Returns how many chats it held. No chat changes.
pub fn dissolve(db: &Connection, trail_id: &str, now: &str) -> Result<usize, BridgeError> {
    store::require(db, trail_id)?;
    let chats: Vec<String> =
        store::members(db, trail_id)?.into_iter().filter(|member| member.kind == TrailMemberKind::Session).map(|member| member.reference).collect();
    let mut own = Vec::with_capacity(chats.len());
    for chat in &chats {
        let worker: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1 AND parent_session_id IS NOT NULL)", params![chat], |row| row.get(0))?;
        if !worker {
            own.push(chat);
        }
    }
    // The trail's own list of what was taken off it goes with the trail.
    let refused: Vec<String> = {
        let mut statement = db.prepare("SELECT ref FROM trail_dismissals WHERE trail_id=?1 AND kind='session'")?;
        let rows = statement.query_map(params![trail_id], |row| row.get(0))?.collect::<Result<_, _>>()?;
        rows
    };
    let transaction = db.unchecked_transaction()?;
    for (index, left) in own.iter().enumerate() {
        for right in own[index + 1..].iter().copied().chain(&refused) {
            separate(&transaction, left, right, now)?;
        }
    }
    transaction.execute("DELETE FROM trails WHERE id=?1", params![trail_id])?;
    transaction.commit()?;
    Ok(chats.len())
}

/// A question waiting on a chat: is it part of this?
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Suggestion {
    pub session_id: String,
    pub trail_id: Option<String>,
    pub with_session_id: Option<String>,
    pub title: String,
}

/// Questions that still make sense: the chat is on no trail, what it was
/// matched with is still there, and the person has not answered already. A chat
/// it was matched with may have found a trail since; then the question is about
/// that trail.
pub fn suggestions(db: &Connection) -> Result<Vec<Suggestion>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT q.session_id, COALESCE(q.trail_id, m.trail_id), CASE WHEN m.trail_id IS NULL THEN q.with_session_id END, COALESCE(t.title, q.title), q.with_session_id
         FROM trail_suggestions q
         JOIN sessions s ON s.id=q.session_id AND s.archived_at IS NULL
         LEFT JOIN trail_members m ON m.kind='session' AND m.ref=q.with_session_id
         LEFT JOIN trails t ON t.id=COALESCE(q.trail_id, m.trail_id)
         LEFT JOIN sessions w ON w.id=q.with_session_id
         WHERE NOT EXISTS(SELECT 1 FROM trail_members own WHERE own.kind='session' AND own.ref=q.session_id)
           AND (t.id IS NULL OR t.archived_at IS NULL)
           AND (t.id IS NOT NULL OR (w.id IS NOT NULL AND w.archived_at IS NULL))
         ORDER BY q.created_at, q.session_id",
    )?;
    let rows = statement
        .query_map([], |row| Ok((Suggestion { session_id: row.get(0)?, trail_id: row.get(1)?, with_session_id: row.get(2)?, title: row.get(3)? }, row.get(4)?)))?
        .collect::<Result<Vec<(Suggestion, Option<String>)>, _>>()?;
    let apart = Apart::read(db)?;
    let mut open = Vec::with_capacity(rows.len());
    for (asked, first_about) in rows {
        let split = first_about.is_some_and(|other| apart.holds(&other, &asked.session_id));
        let refused = match &asked.trail_id {
            Some(trail) => kept_off(db, &apart, trail, &session(&asked.session_id))?,
            None => false,
        };
        if !split && !refused {
            open.push(asked);
        }
    }
    Ok(open)
}

/// The person's answer. Yes puts the chat there; no is remembered. Returns
/// the trail the chat is on now, if any.
pub fn answer(db: &Connection, session_id: &str, accept: bool, now: &str) -> Result<Option<String>, BridgeError> {
    let Some(asked) = suggestions(db)?.into_iter().find(|asked| asked.session_id == session_id) else {
        db.execute("DELETE FROM trail_suggestions WHERE session_id=?1", params![session_id])?;
        return store::trail_of(db, &session(session_id));
    };
    let first_about: Option<String> =
        db.query_row("SELECT with_session_id FROM trail_suggestions WHERE session_id=?1", params![session_id], |row| row.get(0)).optional()?.flatten();
    match (&asked.trail_id, &asked.with_session_id) {
        (Some(trail), _) if accept => {
            join(db, session_id, trail, TrailAddedBy::Person, now)?;
        }
        (None, Some(other)) if accept => {
            form(db, &[other.clone(), session_id.to_owned()], Some(&asked.title), TrailAddedBy::Person, now)?;
        }
        (Some(trail), _) => {
            store::remove_member(db, trail, &session(session_id), now)?;
            // The trail may go; the two chats still are not one piece of work.
            if let Some(other) = &first_about {
                separate(db, session_id, other, now)?;
            }
        }
        (None, Some(other)) => separate(db, session_id, other, now)?,
        (None, None) => {}
    }
    db.execute("DELETE FROM trail_suggestions WHERE session_id=?1", params![session_id])?;
    store::trail_of(db, &session(session_id))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::trails::store::tests::database;
    use crate::trails::timeline::tests::{add_session, attach_pr};
    use serde_json::json;

    fn now() -> DateTime<Utc> {
        "2026-12-25T12:00:00Z".parse().unwrap()
    }

    /// A project `p` with the workspace `w`.
    pub fn workspace(db: &Connection) {
        db.execute("INSERT INTO projects(id,name,path,created_at) VALUES('p','P','/p','now')", []).unwrap();
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('w','p','c','W','main','/p/w','idle','now')", []).unwrap();
    }

    fn say(db: &Connection, id: &str, text: &str) {
        db.execute(
            "INSERT INTO session_entries(id,session_id,sequence,kind,payload,context_visibility,created_at)
             VALUES(?1,?2,1,'user.message',?3,'eligible','2026-12-20T00:00:00Z')",
            params![format!("{id}-1"), id, json!({ "text": text }).to_string()],
        )
        .unwrap();
    }

    pub fn chat_saying(db: &Connection, id: &str, title: &str, day: u32, text: &str) {
        add_session(db, id, "claude", title, Some(&format!("2026-12-{day:02}T00:00:00Z")));
        say(db, id, text);
    }

    fn run(db: &Connection) -> Vec<TrailMemberAdded> {
        let plan = prepare(db, &mut Subjects::default(), now()).unwrap();
        apply(db, &plan, "2026-12-25T12:00:00Z").unwrap()
    }

    fn trails(db: &Connection) -> Vec<(String, Vec<String>)> {
        let mut found: Vec<_> = store::list(db, false)
            .unwrap()
            .into_iter()
            .map(|trail| {
                let mut chats: Vec<String> = store::members(db, &trail.id).unwrap().into_iter().map(|member| member.reference).collect();
                chats.sort();
                (trail.title, chats)
            })
            .collect();
        found.sort();
        found
    }

    fn keys(text: &str) -> Vec<String> {
        subject(text).links.into_iter().collect()
    }

    #[test]
    fn a_first_message_gives_the_records_it_names() {
        assert_eq!(keys("https://github.com/Acme/App/pull/12 please review"), ["github.com/acme/app#12"]);
        assert_eq!(keys("see http://ghe.acme.co/a/b/issues/7#issuecomment-9."), ["ghe.acme.co/a/b#7"]);
        assert_eq!(keys("fix acme/app#12, and (acme/web#3)"), ["github.com/acme/app#12", "github.com/acme/web#3"]);
        assert_eq!(subject("fix #12 and #0012").bare.into_iter().collect::<Vec<_>>(), ["12"]);
        for nothing in ["color #123abc", "page.html#12", "&#39;", "issue 12", "https://example.com/a#12", "##12", "#0"] {
            let read = subject(nothing);
            assert!(read.links.is_empty() && read.bare.is_empty(), "{nothing} named {read:?}");
        }
    }

    #[test]
    fn a_list_of_records_is_not_a_subject() {
        let known: HashSet<String> = (1..=9).map(|number| format!("github.com/a/b#{number}")).collect();
        let count = |text: &str| records(&subject(text), Some("github.com/a/b"), &known).len();
        let three = "https://github.com/a/b/pull/1 https://github.com/a/b/pull/2 #3";
        assert_eq!(count(three), 3);
        assert_eq!(count(&format!("{three} a/b#4")), 0);
        assert_eq!(count(&format!("{three} #5")), 0);
        assert_eq!(count("a/b#1 a/b#2 a/b#3 a/b#4"), 0);
        assert!(!subject("a/b#1 a/b#2 a/b#3 a/b#4").text.is_empty(), "the words still say what the chat is about");
    }

    #[test]
    fn a_backtrace_or_a_numbered_list_does_not_hide_the_link_beside_it() {
        let known: HashSet<String> = ["github.com/a/b#2".to_owned(), "github.com/a/b#70".to_owned()].into();
        let keys = |text: &str| records(&subject(text), Some("github.com/a/b"), &known).into_iter().collect::<Vec<_>>();
        let trace = "https://github.com/a/b/pull/70 panics:\n#0 rust_panic\n#1 begin\n#2 unwrap\n#3 parse\n#4 main";
        assert_eq!(keys(trace), ["github.com/a/b#70"], "frame #2 is not pull request #2");
        assert_eq!(keys("a/b#70 went with option #5, not #2"), ["github.com/a/b#2", "github.com/a/b#70"]);
    }

    #[test]
    fn first_messages_are_forgotten_with_the_chats_no_pass_looks_at() {
        let db = database();
        let mut subjects = Subjects::default();
        chat_saying(&db, "gone", "Gone", 20, "o/r#5");
        chat_saying(&db, "aged", "Aged", 20, "o/r#6");
        chat_saying(&db, "here", "Here", 20, "o/r#7");
        prepare(&db, &mut subjects, now()).unwrap();
        assert_eq!(subjects.0.len(), 3);
        db.execute("UPDATE sessions SET archived_at='t' WHERE id='gone'", []).unwrap();
        db.execute("UPDATE sessions SET started_at='2026-10-01T00:00:00Z' WHERE id='aged'", []).unwrap();
        prepare(&db, &mut subjects, now()).unwrap();
        assert_eq!(subjects.0.keys().collect::<Vec<_>>(), ["here"]);
    }

    #[test]
    fn the_chat_that_built_a_pull_request_and_its_reviews_become_one_trail() {
        let db = database();
        chat_saying(&db, "build", "Archive a chat from the sidebar", 20, "let people archive a chat");
        attach_pr(&db, "build", "https://github.com/o/r/pull/12", "2026-12-20T01:00:00Z", None);
        chat_saying(&db, "review", "r PR #12", 21, "https://github.com/o/r/pull/12 review this adversarialy");
        chat_saying(&db, "other", "Weekly numbers", 21, "how many signups this week");
        let added = run(&db);
        assert_eq!(trails(&db), [("Archive a chat from the sidebar".to_owned(), vec!["build".to_owned(), "review".to_owned()])]);
        assert!(added.len() == 2 && added.iter().all(|added| added.new_trail));
        assert!(run(&db).is_empty(), "a second pass changes nothing");
    }

    #[test]
    fn a_later_chat_joins_the_open_trail_and_says_so() {
        let db = database();
        chat_saying(&db, "a", "Faster search", 20, "https://github.com/o/r/issues/5");
        let trail = store::create(&db, "Faster search", None, "t0").unwrap();
        store::add_member(&db, &trail.id, &session("a"), TrailAddedBy::Person, "t0").unwrap();
        chat_saying(&db, "b", "Search index", 21, "finish o/r#5");
        let added = run(&db);
        assert_eq!(added.len(), 1);
        assert!(!added[0].new_trail);
        assert_eq!((added[0].member.reference.as_str(), added[0].trail_id.as_str()), ("b", trail.id.as_str()));
    }

    #[test]
    fn a_chat_tied_to_two_trails_joins_neither_and_starts_none() {
        let db = database();
        for (id, number) in [("a", 1), ("b", 2)] {
            chat_saying(&db, id, id, 20, &format!("https://github.com/o/r/pull/{number}"));
            let trail = store::create(&db, id, None, "t0").unwrap();
            store::add_member(&db, &trail.id, &session(id), TrailAddedBy::Person, "t0").unwrap();
        }
        chat_saying(&db, "both", "Compare", 21, "compare o/r#1 with o/r#2");
        assert!(run(&db).is_empty());
        assert_eq!(store::trail_of(&db, &session("both")).unwrap(), None);
    }

    #[test]
    fn a_bare_number_counts_only_when_the_project_knows_it() {
        let db = database();
        chat_saying(&db, "build", "Export to CSV", 20, "add csv export");
        attach_pr(&db, "build", "https://github.com/o/r/pull/12", "2026-12-20T01:00:00Z", None);
        chat_saying(&db, "known", "Conflicts", 21, "fix the conflicts in #12");
        chat_saying(&db, "short", "Review", 21, "#12");
        chat_saying(&db, "unknown", "Option", 21, "go with option #3");
        chat_saying(&db, "unknown-too", "Option again", 21, "option #3 is better");
        chat_saying(&db, "elsewhere", "Another project", 21, "what is #12");
        workspace(&db);
        db.execute("UPDATE sessions SET workspace_id='w' WHERE id<>'elsewhere'", []).unwrap();
        run(&db);
        assert_eq!(trails(&db), [("Export to CSV".to_owned(), vec!["build".to_owned(), "known".to_owned(), "short".to_owned()])]);
    }

    #[test]
    fn a_fork_and_the_chat_it_came_from_are_one_piece_of_work() {
        let db = database();
        chat_saying(&db, "a", "Try grid layout", 20, "use a grid");
        chat_saying(&db, "b", "Try grid layout again", 21, "use a grid");
        db.execute("UPDATE sessions SET fork_parent_session_id='a' WHERE id='b'", []).unwrap();
        run(&db);
        assert_eq!(trails(&db).len(), 1);
    }

    #[test]
    fn workers_archived_incognito_internal_and_old_chats_are_left_alone() {
        let db = database();
        for (id, change) in [
            ("worker", "parent_session_id='seen'"),
            ("archived", "archived_at='2026-12-22T00:00:00Z'"),
            ("incognito", "incognito=1"),
            ("internal", "kind='extraction'"),
            ("old", "started_at='2026-10-01T00:00:00Z'"),
        ] {
            chat_saying(&db, id, id, 20, "https://github.com/o/r/pull/12");
            if id == "worker" {
                add_session(&db, "seen", "claude", "Seen", Some("2026-12-20T00:00:00Z"));
            }
            db.execute(&format!("UPDATE sessions SET {change} WHERE id='{id}'"), []).unwrap();
        }
        chat_saying(&db, "only", "Only", 20, "https://github.com/o/r/pull/12");
        assert!(run(&db).is_empty());
    }

    #[test]
    fn undone_groupings_never_come_back() {
        let db = database();
        chat_saying(&db, "a", "Faster search", 20, "o/r#5");
        chat_saying(&db, "b", "Search again", 21, "o/r#5");
        let trail = run(&db)[0].trail_id.clone();
        assert_eq!(dissolve(&db, &trail, "t1").unwrap(), 2);
        assert!(run(&db).is_empty(), "ungrouped chats stay apart");

        chat_saying(&db, "c", "Faster index", 22, "o/r#5");
        let trail = run(&db)[0].trail_id.clone();
        let held = store::members(&db, &trail).unwrap().len();
        assert_eq!(held, 2, "a new chat goes with one of them, never with both");
        store::remove_member(&db, &trail, &session("c"), "t2").unwrap();
        assert!(run(&db).is_empty(), "a chat taken off stays off");
    }

    #[test]
    fn an_answer_given_after_the_plan_was_read_still_counts() {
        let db = database();
        for id in ["a", "b", "c"] {
            chat_saying(&db, id, id, 20, if id == "c" { "o/r#9" } else { "o/r#5" });
        }
        let trail = store::create(&db, "Nine", None, "t0").unwrap();
        chat_saying(&db, "on", "on", 20, "o/r#9");
        store::add_member(&db, &trail.id, &session("on"), TrailAddedBy::Person, "t0").unwrap();
        let plan = prepare(&db, &mut Subjects::default(), now()).unwrap();
        assert_eq!((plan.joins.len(), plan.forms.len()), (1, 1));
        separate(&db, "a", "b", "t1").unwrap();
        separate(&db, "c", "on", "t1").unwrap();
        assert!(apply(&db, &plan, "t2").unwrap().is_empty());
        assert_eq!(store::list(&db, false).unwrap().len(), 1);
    }

    #[test]
    fn one_chat_named_twice_is_no_trail() {
        let db = database();
        chat_saying(&db, "a", "A", 20, "o/r#5");
        assert!(form(&db, &["a".into(), "a".into()], None, TrailAddedBy::Auto, "t").unwrap().is_empty());
        assert!(store::list(&db, true).unwrap().is_empty());
    }

    #[test]
    fn a_chat_taken_off_a_trail_can_still_start_one_with_its_own_fork() {
        let db = database();
        chat_saying(&db, "a", "Faster search", 20, "o/r#5");
        chat_saying(&db, "b", "Search again", 21, "o/r#5");
        let first = run(&db)[0].trail_id.clone();
        store::remove_member(&db, &first, &session("b"), "t1").unwrap();
        chat_saying(&db, "also", "About the same issue", 22, "o/r#5");
        db.execute("INSERT INTO trail_dismissals(trail_id,kind,ref,dismissed_at) VALUES(?1,'session','also','t1')", params![first]).unwrap();
        assert!(run(&db).is_empty(), "what the trail is about does not make a second one beside it");

        chat_saying(&db, "fork", "Search another way", 22, "try a different index");
        db.execute("UPDATE sessions SET fork_parent_session_id='b' WHERE id='fork'", []).unwrap();
        let made = run(&db);
        assert_eq!(made.iter().map(|added| added.member.reference.as_str()).collect::<Vec<_>>(), ["b", "fork"]);
        assert_ne!(made[0].trail_id, first);
    }

    #[test]
    fn a_trail_is_named_after_the_work_not_a_number() {
        for number in ["bridge-harness PR #1774", "Review PR #12", "PR 12", "acme-api issue #410", "Adversarial PR #1679 review", "Chat", "#12"] {
            assert!(!names_the_work(number), "{number}");
        }
        for work in ["Export invoices as PDF", "Next issue in the billing epic", "HTTP 404 on the login page", "Upgrade to Node 22", "Fix error 404", "Fix #12 crash on login", "Upgrade to Node 22 LTS", "ログイン画面の刷新"] {
            assert!(names_the_work(work), "{work}");
        }
        let db = database();
        chat_saying(&db, "a", "r PR #12", 20, "o/r#12");
        chat_saying(&db, "b", "Review PR #12", 21, "o/r#12");
        attach_pr(&db, "b", "https://github.com/o/r/pull/12", "t", None);
        db.execute("UPDATE session_pull_requests SET title='feat(chats)!: archive a chat'", []).unwrap();
        run(&db);
        assert_eq!(trails(&db)[0].0, "Archive a chat");
    }

    #[test]
    fn the_choice_is_off_until_made_and_keeps_when_it_was_made() {
        let db = database();
        assert_eq!(setting(&db).unwrap(), Setting::default());
        assert_eq!(set_enabled(&db, true, "t1").unwrap().enabled_at.as_deref(), Some("t1"));
        assert_eq!(set_enabled(&db, true, "t2").unwrap().enabled_at.as_deref(), Some("t1"), "choosing it again is no change");
        assert!(!set_enabled(&db, false, "t3").unwrap().enabled);
        db.execute("UPDATE configuration_entries SET payload='nonsense' WHERE kind='trail_grouping'", []).unwrap();
        assert!(!setting(&db).unwrap().enabled);
    }

    #[test]
    fn a_question_is_answered_once_and_a_no_is_remembered() {
        let db = database();
        chat_saying(&db, "a", "Dark mode for docs", 20, "add dark mode");
        chat_saying(&db, "b", "Code blocks are white", 21, "fix the code blocks");
        let ask = |db: &Connection| {
            db.execute("INSERT INTO trail_suggestions(session_id,with_session_id,title,created_at) VALUES('b','a','Docs dark mode','t')", []).unwrap();
        };
        ask(&db);
        assert_eq!(suggestions(&db).unwrap()[0].title, "Docs dark mode");
        assert_eq!(answer(&db, "b", false, "t1").unwrap(), None);
        assert!(suggestions(&db).unwrap().is_empty());
        assert!(Apart::read(&db).unwrap().holds("a", "b"));
        ask(&db);
        assert!(suggestions(&db).unwrap().is_empty(), "it is not asked again");

        db.execute("DELETE FROM trail_separations", []).unwrap();
        let trail = answer(&db, "b", true, "t2").unwrap().expect("a yes makes the trail");
        assert_eq!(store::get(&db, &trail).unwrap().unwrap().title, "Docs dark mode");
        assert!(store::members(&db, &trail).unwrap().iter().all(|member| member.added_by == TrailAddedBy::Person));
        assert_eq!(answer(&db, "b", true, "t3").unwrap(), Some(trail), "a second press changes nothing");
    }

    #[test]
    fn a_question_follows_the_other_chat_onto_its_trail() {
        let db = database();
        chat_saying(&db, "a", "Dark mode for docs", 20, "add dark mode");
        chat_saying(&db, "b", "Code blocks are white", 21, "fix the code blocks");
        db.execute("INSERT INTO trail_suggestions(session_id,with_session_id,title,created_at) VALUES('b','a','Docs dark mode','t')", []).unwrap();
        let trail = store::create(&db, "Docs theme", None, "t0").unwrap();
        store::add_member(&db, &trail.id, &session("a"), TrailAddedBy::Person, "t0").unwrap();
        let asked = &suggestions(&db).unwrap()[0];
        assert_eq!((asked.trail_id.as_deref(), asked.title.as_str()), (Some(trail.id.as_str()), "Docs theme"));
        assert_eq!(answer(&db, "b", true, "t1").unwrap(), Some(trail.id));
    }

    #[test]
    fn a_question_that_moved_to_a_trail_is_not_asked_against_an_earlier_no() {
        for said_no in ["taken off", "split from a member"] {
            let db = database();
            for id in ["a", "b", "member"] {
                chat_saying(&db, id, id, 20, "add dark mode");
            }
            let trail = store::create(&db, "Docs theme", None, "t0").unwrap();
            store::add_member(&db, &trail.id, &session("member"), TrailAddedBy::Person, "t0").unwrap();
            if said_no == "taken off" {
                store::remove_member(&db, &trail.id, &session("b"), "t0").unwrap();
            } else {
                separate(&db, "b", "member", "t0").unwrap();
            }
            db.execute("INSERT INTO trail_suggestions(session_id,with_session_id,title,created_at) VALUES('b','a','Docs','t')", []).unwrap();
            assert_eq!(suggestions(&db).unwrap().len(), 1, "about the chat alone it is a fair question");
            store::add_member(&db, &trail.id, &session("a"), TrailAddedBy::Person, "t1").unwrap();
            assert!(suggestions(&db).unwrap().is_empty(), "{said_no}");
        }
    }

    #[test]
    fn a_no_outlives_the_trail_it_was_given_on() {
        let db = database();
        for id in ["a", "b", "c"] {
            chat_saying(&db, id, id, 20, "o/r#5");
        }
        let trail = store::create(&db, "Docs theme", None, "t0").unwrap();
        db.execute("INSERT INTO trail_suggestions(session_id,with_session_id,title,created_at) VALUES('b','a','Docs','t')", []).unwrap();
        for id in ["a", "c"] {
            store::add_member(&db, &trail.id, &session(id), TrailAddedBy::Person, "t0").unwrap();
        }
        assert_eq!(answer(&db, "b", false, "t1").unwrap(), None);
        assert!(Apart::read(&db).unwrap().holds("a", "b"), "the question was first about that chat");
        dissolve(&db, &trail.id, "t2").unwrap();
        assert!(Apart::read(&db).unwrap().holds("b", "c"), "it was kept off the trail that held this one");
        assert!(run(&db).is_empty());
    }

    /// Whatever ties chats together, a plan places each chat at most once,
    /// never joins separated chats, and a trail it makes is held by its keys.
    #[test]
    fn plans_hold_their_promises_over_many_shapes() {
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = |bound: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % bound
        };
        for _ in 0..2_000 {
            let loose: Vec<Loose> = (0..next(9)).map(|id| Loose { id: format!("c{id}"), keys: (0..next(4)).map(|_| format!("k{}", next(6))).collect() }).collect();
            let open: Vec<Open> = (0..next(4))
                .map(|id| Open { id: format!("t{id}"), keys: (0..next(3)).map(|_| format!("k{}", next(6))).collect(), chats: vec![format!("on{id}")], refused: (0..next(2)).map(|_| format!("c{}", next(9))).collect() })
                .collect();
            let mut pairs = HashSet::new();
            for _ in 0..next(4) {
                let (left, right) = (format!("c{}", next(9)), format!("c{}", next(9)));
                if left != right {
                    let (left, right) = ordered(&left, &right);
                    pairs.insert((left.to_owned(), right.to_owned()));
                }
            }
            let apart = Apart(pairs);
            let made = plan(&loose, &open, &apart);
            let mut seen = HashSet::new();
            for id in made.joins.iter().map(|(chat, _)| chat).chain(made.forms.iter().flatten()) {
                assert!(seen.insert(id.clone()), "{id} is placed twice in {made:?}");
            }
            for (chat, trail) in &made.joins {
                assert!(!open.iter().any(|open| open.id == *trail && open.refused.contains(chat)));
            }
            let mut held: Vec<Vec<&String>> = made.forms.iter().map(|form| form.iter().collect()).collect();
            held.extend(open.iter().map(|open| made.joins.iter().filter(|(_, trail)| *trail == open.id).map(|(chat, _)| chat).collect()));
            for members in held {
                for (index, left) in members.iter().enumerate() {
                    assert!(members[index + 1..].iter().all(|right| !apart.holds(left, right)), "{members:?} holds a separated pair");
                }
            }
            for form in &made.forms {
                assert!(form.len() > 1);
                for id in form {
                    let own = &loose.iter().find(|chat| chat.id == *id).unwrap().keys;
                    assert!(form.iter().filter(|other| *other != id).any(|other| !loose.iter().find(|chat| chat.id == **other).unwrap().keys.is_disjoint(own)), "{id} shares nothing in {form:?}");
                }
            }
            assert_eq!(made, plan(&loose, &open, &apart), "the same records give the same plan");
        }
    }
}
