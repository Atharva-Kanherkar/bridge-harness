//! Placement: ask a small model which piece of work a new chat continues.
//!
//! Only for the chats `grouping` found no link for, only while a person groups
//! the sidebar by trail, and each chat once. The model proposes; what happens
//! is decided here. It may name only what it was shown, it must quote both
//! sides, and a quote that is not really there turns a certain answer into a
//! question. Then a second turn sees the two sides of each proposal in full,
//! with their dates, and looks for the reason it is wrong: most wrong
//! proposals are a weekly task matched with last week's, which a list of
//! titles cannot show. What both turns are certain of moves the chat, a likely
//! one asks the person, and anything else leaves the chat where it is.

use std::collections::{BTreeMap, HashMap, HashSet};

use bridge_protocol::messages::{TrailAddedBy, TrailMemberAdded, TrailMemberKind};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;

use super::grouping::{self, Apart, Chat, Subjects};
use super::store;
use crate::title_jobs::{self, Generation};
use crate::{session_titles, BridgeCore, BridgeError};

pub const INSTRUCTIONS: &str = include_str!("place_prompt.txt");
pub const CHECK_INSTRUCTIONS: &str = include_str!("check_prompt.txt");

/// New chats in one read.
pub const MAX_BATCH: usize = 8;
const MAX_TRAILS: usize = 25;
const MAX_LOOSE: usize = 30;
/// Conversations and changes listed under one trail, newest kept.
const MAX_LINES: usize = 6;
/// A chat older than this is not read; one older than [`LOOSE_DAYS`] is not
/// offered as a match either.
const NEW_DAYS: i64 = 7;
const LOOSE_DAYS: i64 = 14;
/// The most chats read in a day, so a flood of chats stays cheap.
pub const MAX_READS_A_DAY: i64 = 200;
const MAX_ATTEMPTS: i64 = 3;
/// How long a chat may go without a reply before it is read on its first
/// message alone.
const REPLY_GRACE: Duration = Duration::minutes(10);
const RETRY_AFTER: Duration = Duration::minutes(15);
const REQUEST_CHARS: usize = 600;
const LOOSE_REQUEST_CHARS: usize = 300;
const REPLY_CHARS: usize = 300;
/// The second turn sees more of a request, and this many chats of a trail.
const CHECK_REQUEST_CHARS: usize = 900;
const CHECK_CHATS: usize = 3;

/// What an alias in the prompt stands for.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Target {
    Trail(String),
    Chat(String),
}

#[derive(Debug, Clone)]
struct Piece {
    target: Target,
    /// What it says, one value a line, ready for comparing quotes. The field
    /// names in front of the values are the prompt's words, not its own.
    text: String,
}

/// One read: the prompt, who runs it, and what its aliases mean.
#[derive(Debug, Clone)]
pub struct Batch {
    pub harness: String,
    pub model: Option<String>,
    pub prompt: String,
    /// The new chats, in prompt order (`n1`, `n2`...).
    pub chats: Vec<String>,
    pieces: HashMap<String, Piece>,
    /// Nothing to match against, so there is nothing to ask.
    pub alone: bool,
}

/// Data goes between tags, so it must not be able to write one.
fn inert(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").replace('<', "\u{2039}").replace('>', "\u{203a}")
}

fn comparable(text: &str) -> String {
    text.to_lowercase()
        .replace(['\u{2018}', '\u{2019}'], "'")
        .replace(['\u{201c}', '\u{201d}'], "\"")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

const FIELDS: [&str; 5] = ["title", "request", "reply", "conversation", "change"];

/// What the `field: value` lines of a piece say, without the field names.
fn values(lines: &str) -> String {
    lines.lines().filter_map(|line| line.split_once(": ")).map(|(_, value)| comparable(value)).collect::<Vec<_>>().join("\n")
}

/// Languages written without spaces have no word edge to look for.
fn unspaced(letter: char) -> bool {
    matches!(letter, '\u{0e00}'..='\u{0eff}' | '\u{1000}'..='\u{109f}' | '\u{1780}'..='\u{17ff}' | '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

/// Whether `text` (from [`values`]) really says `quote`: whole words of it,
/// and at least one that says something. "the" is in every chat.
fn quotes(text: &str, quote: &str) -> bool {
    let quote = comparable(quote);
    // A model may copy the field name along with its value.
    let quote = FIELDS.iter().find_map(|field| quote.strip_prefix(field)?.strip_prefix(':')).unwrap_or(&quote);
    let quote = quote.trim_matches(|letter: char| letter.is_whitespace() || ".,;:!?\"'`()[]\u{2026}".contains(letter));
    if !session_titles::grounded(quote, quote) {
        return false;
    }
    let one_word = |left: Option<char>, right: Option<char>| {
        left.zip(right).is_some_and(|(left, right)| left.is_alphanumeric() && right.is_alphanumeric() && !unspaced(left) && !unspaced(right))
    };
    text.match_indices(quote).any(|(at, _)| {
        !one_word(text[..at].chars().next_back(), quote.chars().next()) && !one_word(quote.chars().next_back(), text[at + quote.len()..].chars().next())
    })
}

/// Whether a chat has said enough to be read, and has not been already.
fn is_due(db: &Connection, chat: &Chat, now: DateTime<Utc>) -> Result<bool, BridgeError> {
    let read: Option<(String, i64, String)> = db
        .query_row("SELECT outcome, attempts, read_at FROM trail_placements WHERE session_id=?1", params![chat.id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .optional()?;
    if let Some((outcome, attempts, read_at)) = read {
        let rested = DateTime::parse_from_rfc3339(&read_at).map_or(true, |at| now - at.with_timezone(&Utc) >= RETRY_AFTER * attempts as i32);
        return Ok(outcome == "failed" && attempts < MAX_ATTEMPTS && rested);
    }
    let waited = DateTime::parse_from_rfc3339(&chat.started).map_or(true, |at| now - at.with_timezone(&Utc) >= REPLY_GRACE);
    Ok(waited || db.query_row("SELECT EXISTS(SELECT 1 FROM session_entries WHERE session_id=?1 AND kind='assistant.message')", params![chat.id], |row| row.get(0))?)
}

/// The next chats to read, newest first, or None when nothing is due. Reads
/// only. `available` says whether a harness can run a turn now.
pub fn next_batch(db: &Connection, subjects: &mut Subjects, now: DateTime<Utc>, available: &dyn Fn(&str) -> bool) -> Result<Option<Batch>, BridgeError> {
    let day_ago = (now - Duration::days(1)).to_rfc3339_opts(SecondsFormat::Secs, true);
    let read_today: i64 = db.query_row("SELECT COUNT(*) FROM trail_placements WHERE read_at>=?1", params![day_ago], |row| row.get(0))?;
    let room = usize::try_from(MAX_READS_A_DAY - read_today).unwrap_or(0).min(MAX_BATCH);
    if room == 0 {
        return Ok(None);
    }
    let placed = grouping::placed(db)?;
    let mut loose: Vec<(Chat, String)> = Vec::new();
    let recent = grouping::chats(db, now - Duration::days(LOOSE_DAYS))?;
    subjects.keep(&recent.iter().map(|chat| chat.id.as_str()).collect());
    for chat in recent.into_iter().rev() {
        if !placed.contains_key(&chat.id) {
            if let Some(said) = subjects.read(db, &chat.id)? {
                loose.push((chat, said.text));
            }
        }
    }
    // Only a chat's own harness reads it. One that cannot is left to links: its
    // words are not sent to a provider the person did not pick for them.
    let reads = |harness: &str| title_jobs::GENERATION_HARNESSES.contains(&harness) && available(harness);
    let since = (now - Duration::days(NEW_DAYS)).format("%Y-%m-%dT%H:%M:%S").to_string();
    let mut picked: Option<(Option<String>, String, Option<String>)> = None;
    let mut new: Vec<usize> = Vec::new();
    for (index, (chat, _)) in loose.iter().enumerate() {
        if new.len() == room || chat.started < since {
            break;
        }
        let other_batch = picked.as_ref().is_some_and(|(project, harness, _)| *project != chat.project || *harness != chat.harness);
        if other_batch || !reads(&chat.harness) || !is_due(db, chat, now)? {
            continue;
        }
        if picked.is_none() {
            picked = Some((chat.project.clone(), chat.harness.clone(), title_jobs::title_model(&chat.harness, chat.model.as_deref())));
        }
        new.push(index);
    }
    let Some((project, harness, model)) = picked else { return Ok(None) };
    let chosen: HashSet<usize> = new.iter().copied().collect();

    let mut pieces = HashMap::new();
    let mut prompt = String::from("<work>\n");
    let mut shown = 0;
    for trail in store::list(db, false)? {
        if shown == MAX_TRAILS {
            break;
        }
        let Some(lines) = trail_lines(db, &trail, project.as_deref())? else { continue };
        shown += 1;
        let alias = format!("t{shown}");
        prompt.push_str(&format!("<piece id=\"{alias}\">\n{lines}</piece>\n"));
        pieces.insert(alias, Piece { target: Target::Trail(trail.id), text: values(&lines) });
    }
    prompt.push_str("</work>\n<loose>\n");
    let others = loose.iter().enumerate().filter(|(index, (chat, _))| !chosen.contains(index) && chat.project == project);
    for (number, (_, (chat, said))) in others.take(MAX_LOOSE).enumerate() {
        let alias = format!("l{}", number + 1);
        let lines = format!("title: {}\nrequest: {}\n", inert(&chat.title), inert(&title_jobs::clip(said, LOOSE_REQUEST_CHARS)));
        prompt.push_str(&format!("<conversation id=\"{alias}\">\n{lines}</conversation>\n"));
        pieces.insert(alias, Piece { target: Target::Chat(chat.id.clone()), text: values(&lines) });
    }
    prompt.push_str("</loose>\n<new>\n");
    let candidates = pieces.len();
    for (number, &index) in new.iter().enumerate() {
        let (chat, said) = &loose[index];
        let alias = format!("n{}", number + 1);
        let mut lines = format!("title: {}\nrequest: {}\n", inert(&chat.title), inert(&title_jobs::clip(said, REQUEST_CHARS)));
        if let Some(reply) = title_jobs::excerpt(db, &chat.id)?.and_then(|excerpt| excerpt.first_reply) {
            lines.push_str(&format!("reply: {}\n", inert(&title_jobs::clip(&reply, REPLY_CHARS))));
        }
        prompt.push_str(&format!("<conversation id=\"{alias}\">\n{lines}</conversation>\n"));
        pieces.insert(alias, Piece { target: Target::Chat(chat.id.clone()), text: values(&lines) });
    }
    prompt.push_str("</new>");
    let chats: Vec<String> = new.iter().map(|&index| loose[index].0.id.clone()).collect();
    Ok(Some(Batch { harness, model, prompt, alone: candidates == 0 && chats.len() == 1, chats, pieces }))
}

/// A trail as the model reads it: its title, its chats, its pull requests and
/// issues. None when it belongs to another project. Links reach across
/// projects, so a trail can hold chats of two: this one is then told nothing
/// of the other but the trail's name.
fn trail_lines(db: &Connection, trail: &store::TrailRow, project: Option<&str>) -> Result<Option<String>, BridgeError> {
    let project_of = "SELECT COALESCE(w.project_id,s.workspace_id) FROM sessions s LEFT JOIN workspaces w ON w.id=s.workspace_id
                      WHERE s.id=?1 AND COALESCE(s.incognito,0)=0";
    let members = store::members(db, &trail.id)?;
    let (mut conversations, mut changes) = (Vec::new(), Vec::new());
    let (mut ours, mut theirs) = (false, false);
    for member in members.iter().filter(|member| member.kind == TrailMemberKind::Session) {
        let of: Option<Option<String>> = db.query_row(project_of, params![member.reference], |row| row.get(0)).optional()?;
        let Some(of) = of else { continue };
        if of.as_deref() != project {
            theirs = true;
            continue;
        }
        ours = true;
        // An archived chat or a worker still says whose trail it is, no more.
        conversations.extend(grouping::chat(db, &member.reference)?.map(|chat| chat.title));
    }
    if !ours && !theirs {
        // No chat says whose it is, so its own workspace does.
        ours = match &trail.workspace_id {
            Some(workspace) => db
                .query_row("SELECT COALESCE(project_id,id) FROM workspaces WHERE id=?1", params![workspace], |row| row.get::<_, String>(0))
                .optional()?
                .is_some_and(|of| Some(of.as_str()) == project),
            None => project.is_none(),
        };
    }
    if !ours {
        return Ok(None);
    }
    for member in &members {
        match member.kind {
            TrailMemberKind::PullRequest => {
                changes.extend(
                    db.query_row(
                        "SELECT p.title FROM session_pull_requests p LEFT JOIN workspaces w ON w.id=p.workspace_id
                         WHERE p.url=?1 AND (?2 OR COALESCE(w.project_id,p.workspace_id) IS ?3) ORDER BY p.fetched_at DESC LIMIT 1",
                        params![member.reference, !theirs, project],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?,
                );
            }
            // An issue does not say which of the two projects it is from.
            TrailMemberKind::Issue if !theirs => changes.extend(super::issues::get(db, &member.reference)?.map(|issue| issue.title)),
            TrailMemberKind::Issue | TrailMemberKind::Session | TrailMemberKind::Note | TrailMemberKind::Outgoing => {}
        }
    }
    let mut lines = format!("title: {}\n", inert(&trail.title));
    for (label, mut titles) in [("conversation", conversations), ("change", changes)] {
        titles.dedup();
        for title in &titles[titles.len().saturating_sub(MAX_LINES)..] {
            lines.push_str(&format!("{label}: {}\n", inert(title)));
        }
    }
    Ok(Some(lines))
}

#[derive(Debug, Deserialize)]
struct Reply {
    placements: Vec<Proposed>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Proposed {
    chat: String,
    with: Option<String>,
    sure: bool,
    here: Option<String>,
    there: Option<String>,
    title: Option<String>,
}

/// What a reply comes to for one chat, after every check that needs no
/// database.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Decision {
    chat: String,
    /// None: it starts something of its own.
    with: Option<Target>,
    sure: bool,
    title: Option<String>,
}

/// Read the reply. None when it is not the JSON asked for. A chat the reply
/// skips has no decision and is read again later.
fn decide(batch: &Batch, reply: &str) -> Option<Vec<Decision>> {
    let (start, end) = (reply.find('{')?, reply.rfind('}')?);
    let reply: Reply = serde_json::from_str(reply.get(start..=end)?).ok()?;
    let mut out: BTreeMap<usize, Decision> = BTreeMap::new();
    for proposed in reply.placements {
        let Some(at) = proposed.chat.strip_prefix('n').and_then(|number| number.parse::<usize>().ok()).and_then(|number| number.checked_sub(1)) else { continue };
        let (Some(chat), Some(own)) = (batch.chats.get(at), batch.pieces.get(&proposed.chat)) else { continue };
        if out.contains_key(&at) {
            continue;
        }
        let named = proposed.with.as_deref().filter(|with| *with != proposed.chat).and_then(|with| batch.pieces.get(with));
        let mut decision = Decision { chat: chat.clone(), with: None, sure: false, title: None };
        if let Some(piece) = named {
            let quoted = |quote: &Option<String>, text: &str| quote.as_deref().is_some_and(|quote| quotes(text, quote));
            let (here, there) = (quoted(&proposed.here, &own.text), quoted(&proposed.there, &piece.text));
            // Neither quote real is a made-up match, not an unsure one.
            if here || there {
                decision.with = Some(piece.target.clone());
                decision.sure = proposed.sure && here && there;
                decision.title = proposed
                    .title
                    .as_deref()
                    .and_then(title_jobs::guard)
                    .filter(|title| session_titles::grounded(title, &format!("{}\n{}", own.text, piece.text)));
            }
        }
        out.insert(at, decision);
    }
    Some(out.into_values().collect())
}

fn record(db: &Connection, batch: &Batch, chat: &str, outcome: &str, cost: &Generation, now: &str) -> Result<(), BridgeError> {
    let share = |total: i64| total / batch.chats.len().max(1) as i64;
    db.execute(
        "INSERT INTO trail_placements(session_id,outcome,attempts,harness,model,tokens,spend_microusd,read_at)
         SELECT ?1,?2,1,?3,?4,?5,?6,?7 WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?1)
         ON CONFLICT(session_id) DO UPDATE SET outcome=excluded.outcome,attempts=attempts+1,harness=excluded.harness,model=excluded.model,
            tokens=tokens+excluded.tokens,spend_microusd=spend_microusd+excluded.spend_microusd,read_at=excluded.read_at",
        params![chat, outcome, batch.harness, batch.model, share(cost.tokens), share(cost.spend_microusd), now],
    )?;
    Ok(())
}

/// Where a match leads.
enum Place {
    /// The open trail it is, or that the matched chat has found since.
    On(String),
    /// Still a chat on no trail.
    Beside(String),
}

/// Where a match leads now, or None when that is gone or the person has said
/// no to it.
fn place_of(db: &Connection, apart: &Apart, chat: &str, with: &Target) -> Result<Option<Place>, BridgeError> {
    let trail = match with {
        Target::Trail(trail) => trail.clone(),
        Target::Chat(other) => {
            if apart.holds(other, chat) || grouping::chat(db, other)?.is_none() {
                return Ok(None);
            }
            match store::trail_of(db, &grouping::session(other))? {
                Some(trail) => trail,
                None => return Ok(Some(Place::Beside(other.clone()))),
            }
        }
    };
    let open = store::get(db, &trail)?.is_some_and(|trail| trail.archived_at.is_none());
    Ok((open && !grouping::kept_off(db, apart, &trail, &grouping::session(chat))?).then_some(Place::On(trail)))
}

/// Carry one decision out, checking again what the read may have outlived.
fn settle_one(db: &Connection, apart: &Apart, decision: &Decision, now: &str, added: &mut Vec<TrailMemberAdded>) -> Result<&'static str, BridgeError> {
    let Some(own) = grouping::chat(db, &decision.chat)? else { return Ok("none") };
    if store::trail_of(db, &grouping::session(&own.id))?.is_some() {
        return Ok("joined");
    }
    let Some(with) = &decision.with else { return Ok("none") };
    let (trail, other, title) = match place_of(db, apart, &own.id, with)? {
        None => return Ok("none"),
        Some(Place::On(trail)) => {
            if decision.sure {
                let joined = grouping::join(db, &own.id, &trail, TrailAddedBy::Auto, now)?;
                let outcome = if joined.is_some() { "joined" } else { "none" };
                added.extend(joined);
                return Ok(outcome);
            }
            let title = store::require(db, &trail)?.title;
            (Some(trail), None, title)
        }
        Some(Place::Beside(other)) => {
            let waiting = grouping::suggestions(db)?.into_iter().find(|asked| asked.session_id == other);
            // The same question from the other side is one question.
            if waiting.as_ref().is_some_and(|asked| asked.with_session_id.as_deref() == Some(own.id.as_str())) {
                return Ok("asked");
            }
            // The other chat would move too, so it must not be one the person
            // is being asked about.
            if decision.sure && waiting.is_none() {
                let made = grouping::form(db, &[other, own.id], decision.title.as_deref(), TrailAddedBy::Auto, now)?;
                let outcome = if made.is_empty() { "none" } else { "joined" };
                added.extend(made);
                return Ok(outcome);
            }
            let title = match (&decision.title, grouping::chat(db, &other)?) {
                (Some(title), _) => title.clone(),
                (None, Some(beside)) => grouping::title_for(db, &[&beside, &own])?,
                (None, None) => return Ok("none"),
            };
            (None, Some(other), title)
        }
    };
    db.execute(
        "INSERT OR REPLACE INTO trail_suggestions(session_id,trail_id,with_session_id,title,created_at) VALUES(?1,?2,?3,?4,?5)",
        params![own.id, trail, other, title, now],
    )?;
    Ok("asked")
}

/// What one read came to.
#[derive(Debug, Default)]
pub struct Settled {
    pub added: Vec<TrailMemberAdded>,
    /// Questions now waiting on the person.
    pub asked: usize,
}

/// What the turns cost, and what they decided. A chat without a decision was
/// not read and is tried again.
#[derive(Debug, Default)]
pub struct Read {
    cost: Generation,
    decisions: Vec<Decision>,
}

fn read_reply(batch: &Batch, reply: Result<Generation, String>) -> Read {
    match reply {
        Ok(cost) => {
            let decisions = decide(batch, &cost.text);
            if decisions.is_none() && !batch.alone {
                eprintln!("trails: a placement reply was not the JSON asked for");
            }
            Read { cost, decisions: decisions.unwrap_or_default() }
        }
        Err(error) => {
            eprintln!("trails: could not read new chats: {error}");
            Read::default()
        }
    }
}

/// A chat in full, and when it was started.
fn whole_chat(db: &Connection, subjects: &mut Subjects, chat: &Chat) -> Result<String, BridgeError> {
    let mut lines = String::new();
    if let Ok(at) = DateTime::parse_from_rfc3339(&chat.started) {
        lines.push_str(&format!("started: {}\n", at.format("%A %d %B %Y")));
    }
    lines.push_str(&format!("title: {}\n", inert(&chat.title)));
    if let Some(said) = subjects.read(db, &chat.id)? {
        lines.push_str(&format!("request: {}\n", inert(&title_jobs::clip(&said.text, CHECK_REQUEST_CHARS))));
    }
    if let Some(reply) = title_jobs::excerpt(db, &chat.id)?.and_then(|excerpt| excerpt.first_reply) {
        lines.push_str(&format!("reply: {}\n", inert(&title_jobs::clip(&reply, REPLY_CHARS))));
    }
    Ok(lines)
}

/// The two sides of every proposal, for the second turn.
#[derive(Debug, Default)]
struct Check {
    prompt: String,
    /// The proposals each pair stands for (`p1`, `p2`...). Two new chats that
    /// name each other are one pair.
    pairs: Vec<Vec<usize>>,
}

/// None when nothing was proposed. A proposal that could not be carried out
/// any more is dropped here, so nothing is sent for it.
fn check_of(db: &Connection, subjects: &mut Subjects, read: &mut Read) -> Result<Option<Check>, BridgeError> {
    let mut check = Check::default();
    let mut seen: HashMap<(String, String), usize> = HashMap::new();
    let apart = Apart::read(db)?;
    for index in 0..read.decisions.len() {
        let decision = &read.decisions[index];
        let Some(with) = decision.with.clone() else { continue };
        if let Target::Chat(other) = &with {
            if let Some(&pair) = seen.get(&(other.clone(), decision.chat.clone())) {
                check.pairs[pair].push(index);
                continue;
            }
        }
        let mut own = grouping::chat(db, &decision.chat)?;
        if store::trail_of(db, &grouping::session(&decision.chat))?.is_some() || place_of(db, &apart, &decision.chat, &with)?.is_none() {
            own = None;
        }
        let existing = match (&own, &with) {
            (None, _) => None,
            (Some(_), Target::Chat(other)) => match grouping::chat(db, other)? {
                Some(other) => Some(format!("<conversation>\n{}</conversation>\n", whole_chat(db, subjects, &other)?)),
                None => None,
            },
            (Some(own), Target::Trail(id)) => match trail_lines(db, &store::require(db, id)?, own.project.as_deref())? {
                Some(lines) => {
                    let mut side = format!("<work>\n{lines}</work>\n");
                    let mut chats = Vec::new();
                    for member in store::members(db, id)?.into_iter().rev().filter(|member| member.kind == TrailMemberKind::Session) {
                        if chats.len() == CHECK_CHATS {
                            break;
                        }
                        if let Some(chat) = grouping::chat(db, &member.reference)?.filter(|chat| chat.project == own.project) {
                            chats.push(format!("<conversation>\n{}</conversation>\n", whole_chat(db, subjects, &chat)?));
                        }
                    }
                    side.extend(chats.into_iter().rev());
                    Some(side)
                }
                None => None,
            },
        };
        let (Some(own), Some(existing)) = (own, existing) else {
            read.decisions[index].with = None;
            continue;
        };
        if let Target::Chat(other) = with {
            seen.insert((own.id.clone(), other), check.pairs.len());
        }
        check.pairs.push(vec![index]);
        let new = whole_chat(db, subjects, &own)?;
        check.prompt.push_str(&format!("<pair id=\"p{}\">\n<existing>\n{existing}</existing>\n<new>\n{new}</new>\n</pair>\n", check.pairs.len()));
    }
    Ok((!check.pairs.is_empty()).then_some(check))
}

#[derive(Debug, Deserialize)]
struct CheckReply {
    checks: Vec<Checked>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Checked {
    pair: String,
    verdict: String,
}

/// Hold the proposals to the second turn's verdicts. A proposal it did not
/// answer for is no decision at all.
fn confirm(read: &mut Read, check: &Check, reply: Result<Generation, String>) {
    let reply = reply.unwrap_or_else(|error| {
        eprintln!("trails: could not check where new chats belong: {error}");
        Generation::default()
    });
    read.cost.tokens += reply.tokens;
    read.cost.spend_microusd += reply.spend_microusd;
    let answered: Vec<Checked> = reply
        .text
        .find('{')
        .zip(reply.text.rfind('}'))
        .and_then(|(start, end)| reply.text.get(start..=end))
        .and_then(|json| serde_json::from_str::<CheckReply>(json).ok())
        .map(|reply| reply.checks)
        .unwrap_or_default();
    let mut unread: HashSet<usize> = HashSet::new();
    for (number, proposals) in check.pairs.iter().enumerate() {
        let alias = format!("p{}", number + 1);
        // One pair moves both chats, so both answers have to be sure of it.
        let sure = proposals.iter().all(|&index| read.decisions[index].sure);
        let verdict = answered.iter().find(|checked| checked.pair == alias).map(|checked| checked.verdict.trim().to_lowercase());
        for &index in proposals {
            let decision = &mut read.decisions[index];
            match verdict.as_deref() {
                Some("same") => decision.sure = sure,
                Some("unclear") => decision.sure = false,
                Some("different") => decision.with = None,
                _ => {
                    unread.insert(index);
                }
            }
        }
    }
    let mut index = 0;
    read.decisions.retain(|_| {
        index += 1;
        !unread.contains(&(index - 1))
    });
}

/// The decisions in the order to carry them out: one that names another new
/// chat waits until that chat has its own place, so it follows it there. Chats
/// that wait for each other go in the order they were read.
fn in_order(decisions: &[Decision]) -> Vec<&Decision> {
    let mut left: Vec<&Decision> = decisions.iter().collect();
    let mut out = Vec::with_capacity(left.len());
    while !left.is_empty() {
        let ready = left.iter().position(|decision| match &decision.with {
            Some(Target::Chat(other)) => !left.iter().any(|waiting| waiting.chat == *other),
            Some(Target::Trail(_)) | None => true,
        });
        out.push(left.remove(ready.unwrap_or(0)));
    }
    out
}

fn carry_out(db: &Connection, batch: &Batch, read: &Read, now: &str) -> Result<Settled, BridgeError> {
    let mut out = Settled::default();
    let apart = Apart::read(db)?;
    let mut outcomes: HashMap<&str, &str> = HashMap::new();
    for decision in in_order(&read.decisions) {
        outcomes.insert(&decision.chat, settle_one(db, &apart, decision, now, &mut out.added)?);
    }
    // Written last: a later decision may have moved a chat an earlier one left.
    let unread = if batch.alone { "none" } else { "failed" };
    for chat in &batch.chats {
        let placed = store::trail_of(db, &grouping::session(chat))?.is_some();
        let outcome = if placed { "joined" } else { outcomes.get(chat.as_str()).copied().unwrap_or(unread) };
        record(db, batch, chat, outcome, &read.cost, now)?;
        out.asked += usize::from(db.query_row("SELECT EXISTS(SELECT 1 FROM trail_suggestions WHERE session_id=?1)", params![chat], |row| row.get::<_, bool>(0))?);
    }
    Ok(out)
}

/// Carry the decisions out, all of them or none. Every chat in the batch gets
/// a row either way, so none is read again and again for one answer.
pub fn settle(db: &Connection, batch: &Batch, read: &Read, now: &str) -> Result<Settled, BridgeError> {
    // A person may have switched it off while the model was reading. What the
    // read cost is still written down, and the chats can be read again later.
    if !grouping::setting(db)?.enabled {
        for chat in &batch.chats {
            record(db, batch, chat, "failed", &read.cost, now)?;
        }
        return Ok(Settled::default());
    }
    let transaction = db.unchecked_transaction()?;
    match carry_out(&transaction, batch, read, now) {
        Ok(settled) => {
            transaction.commit()?;
            Ok(settled)
        }
        Err(error) => {
            transaction.rollback()?;
            for chat in &batch.chats {
                record(db, batch, chat, "failed", &read.cost, now)?;
            }
            Err(error)
        }
    }
}

/// Runs one tool-less turn: harness, model, instructions, prompt.
pub type Ask<'a> = &'a dyn Fn(&str, Option<&str>, &str, &str) -> Result<Generation, String>;

/// Read one batch of chats. None when nothing is due. The store is not locked
/// while the model runs.
pub fn read_once(core: &BridgeCore, subjects: &mut Subjects, now: impl Fn() -> DateTime<Utc>, available: &dyn Fn(&str) -> bool, ask: Ask<'_>) -> Result<Option<Settled>, BridgeError> {
    let at = now();
    let batch = core.with_read(|db| if grouping::setting(db)?.enabled { next_batch(db, subjects, at, available) } else { Ok(None) })?;
    let Some(batch) = batch else { return Ok(None) };
    let turn = |instructions: &str, prompt: &str| ask(&batch.harness, batch.model.as_deref(), instructions, prompt);
    let mut read = if batch.alone { Read::default() } else { read_reply(&batch, turn(INSTRUCTIONS, &batch.prompt)) };
    // Turned off during the first turn: nothing more is sent.
    if let Some(check) = core.with_read(|db| if grouping::setting(db)?.enabled { check_of(db, subjects, &mut read) } else { Ok(None) })? {
        let reply = turn(CHECK_INSTRUCTIONS, &check.prompt);
        confirm(&mut read, &check, reply);
    }
    let db = core.db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    settle(&db, &batch, &read, &now().to_rfc3339_opts(SecondsFormat::Secs, true)).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trails::grouping::tests::{chat_saying, workspace};
    use crate::trails::store::tests::database;
    use crate::trails::timeline::tests::attach_pr;
    use serde_json::{json, Value};

    fn now() -> DateTime<Utc> {
        "2026-12-25T12:00:00Z".parse().unwrap()
    }

    fn on(db: &Connection) {
        workspace(db);
        grouping::set_enabled(db, true, "2026-12-01T00:00:00Z").unwrap();
    }

    fn trail(db: &Connection, title: &str, chats: &[&str]) -> String {
        let trail = store::create(db, title, None, "2026-12-20T00:00:00Z").unwrap();
        for chat in chats {
            store::add_member(db, &trail.id, &grouping::session(chat), TrailAddedBy::Person, "2026-12-20T00:00:00Z").unwrap();
        }
        trail.id
    }

    fn batch(db: &Connection) -> Option<Batch> {
        next_batch(db, &mut Subjects::default(), now(), &|_| true).unwrap()
    }

    fn reply(placements: Value) -> Result<Generation, String> {
        Ok(Generation { text: json!({ "placements": placements }).to_string(), tokens: 80, spend_microusd: 160 })
    }

    fn answer(db: &Connection, placements: Value) -> Settled {
        let batch = batch(db).expect("something is due");
        settle(db, &batch, &read_reply(&batch, reply(placements)), "2026-12-25T12:00:00Z").unwrap()
    }

    fn outcome(db: &Connection, chat: &str) -> String {
        db.query_row("SELECT outcome FROM trail_placements WHERE session_id=?1", params![chat], |row| row.get(0)).unwrap()
    }

    /// A trail about dark mode, and one new chat that continues it.
    fn dark_mode(db: &Connection) -> String {
        on(db);
        chat_saying(db, "old", "Dark mode for the docs", 10, "add a dark theme to the docs site");
        let id = trail(db, "Docs dark mode", &["old"]);
        chat_saying(db, "new", "White code blocks", 24, "the code blocks are still white in docs dark mode");
        id
    }

    #[test]
    fn a_certain_quoted_answer_moves_the_chat() {
        let db = database();
        let id = dark_mode(&db);
        let settled = answer(&db, json!([{"chat":"n1","with":"t1","sure":true,"here":"docs dark  MODE","there":"Docs dark mode"}]));
        assert_eq!(settled.added.len(), 1);
        assert_eq!(store::trail_of(&db, &grouping::session("new")).unwrap(), Some(id));
        assert_eq!(outcome(&db, "new"), "joined");
        assert!(batch(&db).is_none(), "a chat is read once");
    }

    #[test]
    fn a_likely_answer_or_a_quote_that_is_not_there_only_asks() {
        for (sure, there) in [(false, "Docs dark mode"), (true, "a night theme")] {
            let db = database();
            let id = dark_mode(&db);
            let settled = answer(&db, json!([{"chat":"n1","with":"t1","sure":sure,"here":"docs dark mode","there":there}]));
            assert!(settled.added.is_empty() && settled.asked == 1);
            assert_eq!(store::trail_of(&db, &grouping::session("new")).unwrap(), None);
            let asked = grouping::suggestions(&db).unwrap();
            assert_eq!((asked[0].session_id.as_str(), asked[0].trail_id.as_deref(), asked[0].title.as_str()), ("new", Some(id.as_str()), "Docs dark mode"));
        }
    }

    #[test]
    fn a_quote_is_whole_words_that_say_something() {
        let text = values("title: Docs dark mode\nrequest: The code blocks in PR #12 aren't dark. \u{30ed}\u{30b0}\u{30a4}\u{30f3}\u{753b}\u{9762}\u{306e}\u{5237}\u{65b0}\nconversation: Request: a night theme\n");
        for said in ["docs dark mode", "Title: Docs dark mode", "\"code blocks\"", "code blocks\u{2026}", "#12", "PR #12", "aren\u{2019}t dark.", "\u{30ed}\u{30b0}\u{30a4}\u{30f3}\u{753b}\u{9762}", "request: a night theme"] {
            assert!(quotes(&text, said), "{said}");
        }
        for not in ["title:", "title", "request:", "conversation", "conversation:", "the", "in", "The", "", "...", "ocs dark", "dark mod", "#1", "mode the code", "a night theme park"] {
            assert!(!quotes(&text, not), "{not}");
        }
    }

    #[test]
    fn answers_about_things_never_shown_are_dropped() {
        for placement in [
            json!({"chat":"n1","with":"t9","sure":true,"here":"docs dark mode","there":"Docs dark mode"}),
            json!({"chat":"n1","with":"n1","sure":true,"here":"docs dark mode","there":"docs dark mode"}),
            json!({"chat":"n1","with":"t1","sure":true,"here":"made up","there":"also made up"}),
            json!({"chat":"n1","with":"t1","sure":true,"here":"title:","there":"title:"}),
            json!({"chat":"n1","with":"t1","sure":true,"here":"the","there":"conversation"}),
            json!({"chat":"n1","with":"t1","sure":true}),
            json!({"chat":"n1","with":null}),
        ] {
            let db = database();
            dark_mode(&db);
            let settled = answer(&db, json!([placement, {"chat":"n7","with":"t1","sure":true}, {"chat":"n0","with":"t1"}, {"chat":"zz"}]));
            assert!(settled.added.is_empty() && settled.asked == 0, "{placement}");
            assert_eq!(outcome(&db, "new"), "none");
        }
    }

    #[test]
    fn two_loose_chats_become_a_trail_named_only_in_words_they_used() {
        for (title, expected) in [("Docs dark mode", "Docs dark mode"), ("Quarterly revenue plan", "Dark mode for the docs"), ("Title of the reply", "Dark mode for the docs")] {
            let db = database();
            on(&db);
            chat_saying(&db, "a", "Dark mode for the docs", 23, "add a dark theme to the docs site");
            chat_saying(&db, "b", "White code blocks", 24, "the code blocks are still white in docs dark mode");
            let settled = answer(&db, json!([
                {"chat":"n1","with":"n2","sure":true,"here":"docs dark mode","there":"Dark mode for the docs","title":title},
                {"chat":"n2","with":"n1","sure":true,"here":"Dark mode for the docs","there":"docs dark mode","title":title},
            ]));
            assert_eq!(settled.added.len(), 2, "each chat joins once");
            let trails = store::list(&db, false).unwrap();
            assert_eq!((trails.len(), trails[0].title.as_str()), (1, expected));
        }
    }

    #[test]
    fn one_question_per_pair() {
        let db = database();
        on(&db);
        chat_saying(&db, "a", "Dark mode for the docs", 23, "add a dark theme to the docs site");
        chat_saying(&db, "b", "White code blocks", 24, "the code blocks are still white in docs dark mode");
        answer(&db, json!([
            {"chat":"n1","with":"n2","here":"docs dark mode","there":"Dark mode for the docs"},
            {"chat":"n2","with":"n1","here":"Dark mode for the docs","there":"docs dark mode"},
        ]));
        assert_eq!(grouping::suggestions(&db).unwrap().len(), 1);
    }

    /// Three new chats read in one batch, and where each `(chat, with, sure)`
    /// ends up. `with` is a chat, or a trail's alias.
    fn together(db: &Connection, answers: &[(&str, &str, bool)]) -> Settled {
        for id in ["a", "b", "c"] {
            chat_saying(db, id, &format!("Dark mode {id}"), 24, "docs dark mode");
        }
        let due = batch(db).unwrap();
        let alias = |chat: &str| due.chats.iter().position(|other| other == chat).map_or_else(|| chat.to_owned(), |at| format!("n{}", at + 1));
        let placements: Vec<Value> = answers
            .iter()
            .map(|(chat, with, sure)| json!({"chat":alias(chat),"with":alias(with),"sure":sure,"here":"dark mode","there":"dark mode"}))
            .collect();
        settle(db, &due, &read_reply(&due, reply(json!(placements))), "2026-12-25T12:00:00Z").unwrap()
    }

    fn delete(db: &Connection, chat: &str) {
        db.execute("DELETE FROM session_entries WHERE session_id=?1", params![chat]).unwrap();
        db.execute("DELETE FROM sessions WHERE id=?1", params![chat]).unwrap();
    }

    fn on_trail(db: &Connection, chat: &str) -> Option<String> {
        store::trail_of(db, &grouping::session(chat)).unwrap()
    }

    #[test]
    fn a_chat_follows_another_new_chat_to_where_that_one_goes() {
        for answers in [[("a", "b", true), ("b", "c", true), ("c", "t1", true)], [("c", "b", true), ("b", "a", true), ("a", "t1", true)]] {
            let db = database();
            let id = dark_mode(&db);
            delete(&db, "new");
            let settled = together(&db, &answers);
            assert_eq!(settled.added.len(), 3);
            for chat in ["a", "b", "c"] {
                assert_eq!((on_trail(&db, chat), outcome(&db, chat)), (Some(id.clone()), "joined".to_owned()));
            }
            assert_eq!(store::list(&db, true).unwrap().len(), 1, "no second trail");
        }
    }

    #[test]
    fn a_chat_with_an_open_question_is_not_moved_by_another_answer() {
        let db = database();
        let id = dark_mode(&db);
        delete(&db, "new");
        let settled = together(&db, &[("a", "b", true), ("b", "t1", false), ("c", "t1", true)]);
        assert_eq!((settled.added.len(), settled.asked), (1, 2));
        assert_eq!((on_trail(&db, "a"), on_trail(&db, "b"), on_trail(&db, "c")), (None, None, Some(id)));
        assert_eq!((outcome(&db, "a").as_str(), outcome(&db, "b").as_str()), ("asked", "asked"));
    }

    #[test]
    fn an_outcome_says_where_the_chat_ended_up() {
        let db = database();
        on(&db);
        let settled = together(&db, &[("a", "b", true), ("b", "nothing", true)]);
        assert_eq!((settled.added.len(), settled.asked), (2, 0));
        assert_eq!((outcome(&db, "a").as_str(), outcome(&db, "b").as_str()), ("joined", "joined"));
        assert_eq!(outcome(&db, "c"), "failed", "no answer, so it is read again");
    }

    #[test]
    fn two_chats_move_together_only_when_both_are_sure() {
        for (first, second) in [(true, false), (false, true)] {
            let db = database();
            on(&db);
            for id in ["a", "b"] {
                chat_saying(&db, id, &format!("Dark mode {id}"), 24, "docs dark mode");
            }
            let due = batch(&db).unwrap();
            let mut read = read_reply(&due, reply(json!([
                {"chat":"n1","with":"n2","sure":first,"here":"dark mode","there":"dark mode"},
                {"chat":"n2","with":"n1","sure":second,"here":"dark mode","there":"dark mode"},
            ])));
            let check = check_of(&db, &mut Subjects::default(), &mut read).unwrap().unwrap();
            confirm(&mut read, &check, Ok(Generation { text: r#"{"checks":[{"pair":"p1","verdict":"same"}]}"#.into(), ..Generation::default() }));
            let settled = settle(&db, &due, &read, "2026-12-25T12:00:00Z").unwrap();
            assert_eq!((settled.added.len(), settled.asked, grouping::suggestions(&db).unwrap().len()), (0, 1, 1));
            assert_eq!((outcome(&db, "a").as_str(), outcome(&db, "b").as_str()), ("asked", "asked"));
        }
    }

    #[test]
    fn a_chat_deleted_or_archived_while_it_was_read_stops_nothing() {
        for (gone, deleted) in [("old", true), ("old", false), ("new", true), ("new", false)] {
            let db = database();
            on(&db);
            chat_saying(&db, "old", "Dark mode for the docs", 14, "add a dark theme to the docs site");
            chat_saying(&db, "new", "White code blocks", 24, "still white in docs dark mode");
            chat_saying(&db, "other", "Rename settings", 23, "rename the settings page");
            let due = batch(&db).unwrap();
            assert_eq!(due.chats, ["new", "other"]);
            if deleted {
                delete(&db, gone);
            } else {
                db.execute("UPDATE sessions SET archived_at='t' WHERE id=?1", params![gone]).unwrap();
            }
            let read = read_reply(&due, reply(json!([
                {"chat":"n1","with":"l1","sure":false,"here":"docs dark mode","there":"Dark mode for the docs","title":"Docs dark mode"},
                {"chat":"n2","with":null},
            ])));
            let settled = settle(&db, &due, &read, "2026-12-25T12:00:00Z").unwrap();
            assert_eq!((settled.added.len(), settled.asked), (0, 0), "{gone}");
            assert_eq!(outcome(&db, "other"), "none", "{gone}");
        }
    }

    #[test]
    fn a_batch_that_cannot_be_written_changes_nothing_and_counts_as_a_try() {
        let db = database();
        let id = dark_mode(&db);
        chat_saying(&db, "second", "Dark footer", 23, "the footer is not dark yet");
        let due = batch(&db).unwrap();
        db.execute_batch("CREATE TRIGGER full BEFORE INSERT ON trail_suggestions BEGIN SELECT RAISE(ABORT,'disk full'); END").unwrap();
        let read = read_reply(&due, reply(json!([
            {"chat":"n1","with":"t1","sure":true,"here":"docs dark mode","there":"Docs dark mode"},
            {"chat":"n2","with":"t1","sure":false,"here":"dark footer","there":"Docs dark mode"},
        ])));
        assert!(settle(&db, &due, &read, "2026-12-25T12:00:00Z").is_err());
        assert_eq!(on_trail(&db, "new"), None, "half a batch is not kept");
        assert_eq!(store::members(&db, &id).unwrap().len(), 1);
        assert_eq!((outcome(&db, "new").as_str(), outcome(&db, "second").as_str()), ("failed", "failed"));
        assert!(batch(&db).is_none(), "it rests before the next try");
    }

    #[test]
    fn what_a_person_said_no_to_stays_no() {
        let db = database();
        let id = dark_mode(&db);
        store::add_member(&db, &id, &grouping::session("new"), TrailAddedBy::Person, "t").unwrap();
        store::remove_member(&db, &id, &grouping::session("new"), "t").unwrap();
        let sure = json!([{"chat":"n1","with":"t1","sure":true,"here":"docs dark mode","there":"Docs dark mode"}]);
        let settled = answer(&db, sure.clone());
        assert!(settled.added.is_empty() && settled.asked == 0);

        let db = database();
        dark_mode(&db);
        grouping::separate(&db, "new", "old", "t").unwrap();
        let settled = answer(&db, sure);
        assert!(settled.added.is_empty() && settled.asked == 0, "nor onto a trail that holds a chat it was split from");
    }

    #[test]
    fn a_failed_read_is_tried_three_times_and_no_more() {
        let db = database();
        dark_mode(&db);
        let mut at = now();
        for attempt in 1..=3 {
            let due = next_batch(&db, &mut Subjects::default(), at, &|_| true).unwrap().unwrap_or_else(|| panic!("attempt {attempt}"));
            let bad = if attempt == 1 { Err("offline".to_owned()) } else { Ok(Generation { text: "I think {so".into(), ..Generation::default() }) };
            settle(&db, &due, &read_reply(&due, bad), &at.to_rfc3339()).unwrap();
            assert!(next_batch(&db, &mut Subjects::default(), at + Duration::minutes(1), &|_| true).unwrap().is_none(), "it rests first");
            at += Duration::hours(1);
        }
        assert!(next_batch(&db, &mut Subjects::default(), at, &|_| true).unwrap().is_none());
    }

    #[test]
    fn a_chat_waits_for_its_reply_and_old_or_silent_chats_are_never_read() {
        let db = database();
        on(&db);
        chat_saying(&db, "fresh", "Fresh", 25, "add a dark theme");
        db.execute("UPDATE sessions SET started_at='2026-12-25T11:59:00Z' WHERE id='fresh'", []).unwrap();
        chat_saying(&db, "old", "Old", 15, "add a light theme");
        chat_saying(&db, "hello", "Hello", 24, "hi");
        assert!(batch(&db).is_none());
        db.execute(
            "INSERT INTO session_entries(id,session_id,sequence,kind,payload,context_visibility,created_at) VALUES('r','fresh',2,'assistant.message',?1,'eligible','t')",
            params![json!({"text":"I added <b>it</b>"}).to_string()],
        )
        .unwrap();
        let due = batch(&db).unwrap();
        assert_eq!(due.chats, ["fresh"]);
        assert!(due.prompt.contains("reply: I added \u{2039}b\u{203a}it"), "a message cannot write a tag: {}", due.prompt);
        assert!(!due.alone, "the older chat is still a candidate");
    }

    #[test]
    fn other_projects_are_never_shown() {
        let db = database();
        dark_mode(&db);
        db.execute("UPDATE sessions SET workspace_id='w' WHERE id='new'", []).unwrap();
        let due = batch(&db).unwrap();
        assert!(due.alone && !due.prompt.contains("Docs dark mode"), "{}", due.prompt);
        let settled = settle(&db, &due, &Read::default(), "2026-12-25T12:00:00Z").unwrap();
        assert!(settled.added.is_empty());
        assert_eq!(outcome(&db, "new"), "none");
    }

    #[test]
    fn a_trail_of_two_projects_shows_each_only_its_own() {
        let db = database();
        let id = dark_mode(&db);
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('alone',NULL,'c','W','main','/alone','idle','now')", []).unwrap();
        for (chat, title, change) in [("theirs", "Secret merger", "workspace_id='w'"), ("shelved", "Shelved plan", "archived_at='t'"), ("helper", "Worker run", "parent_session_id='old'")] {
            chat_saying(&db, chat, title, 10, "unrelated words");
            db.execute(&format!("UPDATE sessions SET {change} WHERE id='{chat}'"), []).unwrap();
        }
        attach_pr(&db, "theirs", "https://github.com/o/r/pull/12", "t", None);
        let pull = bridge_protocol::messages::TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: "https://github.com/o/r/pull/12".into() };
        store::add_member(&db, &id, &pull, TrailAddedBy::Auto, "t").unwrap();
        for chat in ["shelved", "helper"] {
            store::add_member(&db, &id, &grouping::session(chat), TrailAddedBy::Person, "t").unwrap();
        }
        let row = store::require(&db, &id).unwrap();
        assert_eq!(trail_lines(&db, &row, None).unwrap().unwrap(), "title: Docs dark mode\nconversation: Dark mode for the docs\nchange: Archive a chat\n");
        store::add_member(&db, &id, &grouping::session("theirs"), TrailAddedBy::Person, "t").unwrap();
        assert_eq!(trail_lines(&db, &row, None).unwrap().unwrap(), "title: Docs dark mode\nconversation: Dark mode for the docs\n");
        assert_eq!(trail_lines(&db, &row, Some("p")).unwrap().unwrap(), "title: Docs dark mode\nconversation: Secret merger\nchange: Archive a chat\n");
        assert_eq!(trail_lines(&db, &row, Some("alone")).unwrap(), None);
    }

    #[test]
    fn a_trail_without_chats_belongs_to_its_workspace() {
        let db = database();
        on(&db);
        db.execute("INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES('alone',NULL,'c','W','main','/alone','idle','now')", []).unwrap();
        for (workspace, whose) in [(Some("w"), Some(Some("p"))), (Some("alone"), Some(Some("alone"))), (None, Some(None)), (Some("deleted"), None)] {
            let row = store::create(&db, "Planned", workspace, "t").unwrap();
            for project in [None, Some("p"), Some("alone"), Some("deleted")] {
                assert_eq!(trail_lines(&db, &row, project).unwrap().is_some(), whose == Some(project), "{workspace:?} read from {project:?}");
            }
        }
    }

    #[test]
    fn a_chat_is_read_by_its_own_harness_or_not_at_all() {
        let db = database();
        dark_mode(&db);
        chat_saying(&db, "newest", "Dark footer", 24, "the footer is not dark yet");
        for harness in ["cursor", "codex"] {
            db.execute("UPDATE sessions SET harness=?1, started_at='2026-12-24T09:00:00Z' WHERE id='newest'", params![harness]).unwrap();
            let due = next_batch(&db, &mut Subjects::default(), now(), &|harness| harness == "claude").unwrap().unwrap();
            assert_eq!((due.harness.as_str(), due.chats.as_slice()), ("claude", ["new".to_owned()].as_slice()), "{harness} cannot run, and holds nothing up");
        }
        let due = next_batch(&db, &mut Subjects::default(), now(), &|_| true).unwrap().unwrap();
        assert_eq!((due.harness.as_str(), due.chats.as_slice()), ("codex", ["newest".to_owned()].as_slice()));
    }

    #[test]
    fn a_trails_pull_requests_are_shown_and_can_be_quoted() {
        let db = database();
        let id = dark_mode(&db);
        attach_pr(&db, "old", "https://github.com/o/r/pull/12", "t", None);
        let pull = bridge_protocol::messages::TrailMemberRef { kind: TrailMemberKind::PullRequest, reference: "https://github.com/o/r/pull/12".into() };
        store::add_member(&db, &id, &pull, TrailAddedBy::Auto, "t").unwrap();
        assert!(batch(&db).unwrap().prompt.contains("change: Archive a chat"));
    }

    #[test]
    fn nothing_runs_when_it_is_off_or_no_harness_can() {
        let db = database();
        dark_mode(&db);
        assert!(next_batch(&db, &mut Subjects::default(), now(), &|_| false).unwrap().is_none());
        let due = batch(&db).unwrap();
        grouping::set_enabled(&db, false, "t").unwrap();
        let sure = read_reply(&due, reply(json!([{"chat":"n1","with":"t1","sure":true,"here":"docs dark mode","there":"Docs dark mode"}])));
        let late = settle(&db, &due, &sure, "t").unwrap();
        assert!(late.added.is_empty(), "switched off while the model was reading");
        assert_eq!(outcome(&db, "new"), "failed");

        let dir = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(dir.path());
        chat_saying(&core.db.lock().unwrap(), "new", "White code blocks", 24, "the code blocks are still white");
        assert!(read_once(&core, &mut Subjects::default(), now, &|_| true, &|_, _, _, _| panic!("asked while off")).unwrap().is_none());
    }

    /// Both turns on the dark mode chat: a certain proposal, then `verdict`.
    fn checked(verdict: Result<Value, String>) -> (BridgeCore, tempfile::TempDir, Settled, String) {
        let dir = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(dir.path());
        dark_mode(&core.db.lock().unwrap());
        let shown = std::cell::RefCell::new(String::new());
        let settled = read_once(&core, &mut Subjects::default(), now, &|_| true, &|_, _, instructions, prompt| {
            if instructions == INSTRUCTIONS {
                return reply(json!([{"chat":"n1","with":"t1","sure":true,"here":"docs dark mode","there":"Docs dark mode"}]));
            }
            assert_eq!(instructions, CHECK_INSTRUCTIONS);
            shown.borrow_mut().push_str(prompt);
            verdict.clone().map(|checks| Generation { text: json!({ "checks": checks }).to_string(), tokens: 20, spend_microusd: 40 })
        })
        .unwrap()
        .expect("something was due");
        (core, dir, settled, shown.into_inner())
    }

    #[test]
    fn a_certain_answer_moves_a_chat_only_when_the_second_turn_agrees() {
        for (verdict, joined, asked, ends) in [("same", 1, 0, "joined"), ("Unclear", 0, 1, "asked"), ("different", 0, 0, "none"), ("yes!", 0, 0, "failed")] {
            let (core, _dir, settled, shown) = checked(Ok(json!([{"pair":"p1","verdict":verdict},{"pair":"p9","verdict":"same"}])));
            assert_eq!((settled.added.len(), settled.asked), (joined, asked), "{verdict}");
            let db = core.db.lock().unwrap();
            assert_eq!(outcome(&db, "new"), ends);
            let cost: (i64, i64) = db.query_row("SELECT SUM(tokens), SUM(spend_microusd) FROM trail_placements", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
            assert_eq!(cost, (100, 200), "both turns are paid for");
            for part in ["<work>\ntitle: Docs dark mode", "started: Thursday 10 December 2026", "request: add a dark theme to the docs site", "<new>\nstarted: Thursday 24 December 2026\ntitle: White code blocks"] {
                assert!(shown.contains(part), "{part:?} is not in {shown}");
            }
        }
        let (core, _dir, settled, _) = checked(Err("offline".into()));
        assert!(settled.added.is_empty() && settled.asked == 0);
        assert_eq!(outcome(&core.db.lock().unwrap(), "new"), "failed", "it is tried again");
    }

    #[test]
    fn turning_it_off_during_the_first_turn_stops_the_second() {
        let dir = tempfile::tempdir().unwrap();
        let core = BridgeCore::for_tests(dir.path());
        dark_mode(&core.db.lock().unwrap());
        let settled = read_once(&core, &mut Subjects::default(), now, &|_| true, &|_, _, instructions, _| {
            assert_eq!(instructions, INSTRUCTIONS, "nothing is sent once it is off");
            grouping::set_enabled(&core.db.lock().unwrap(), false, "t").unwrap();
            reply(json!([{"chat":"n1","with":"t1","sure":true,"here":"docs dark mode","there":"Docs dark mode"}]))
        });
        assert!(settled.unwrap().unwrap().added.is_empty());
        let db = core.db.lock().unwrap();
        let spent: i64 = db.query_row("SELECT SUM(spend_microusd) FROM trail_placements", [], |row| row.get(0)).unwrap();
        assert_eq!(spent, 160, "the first turn was paid for");
    }

    #[test]
    fn nothing_is_checked_that_could_not_be_carried_out() {
        type Change = fn(&Connection, &str);
        let changes: [(&str, Change); 5] = [
            ("the trail was archived", |db, id| {
                store::set_archived(db, id, true, "t").unwrap();
            }),
            ("the chat was taken off it", |db, id| {
                store::remove_member(db, id, &grouping::session("new"), "t").unwrap();
            }),
            ("the chat was split from one on it", |db, _| grouping::separate(db, "new", "old", "t").unwrap()),
            ("the chat found another trail", |db, _| {
                trail(db, "Elsewhere", &["new"]);
            }),
            ("the trail went to another project", |db, _| {
                db.execute("UPDATE sessions SET workspace_id='w' WHERE id='old'", []).unwrap();
            }),
        ];
        for (what, change) in changes {
            let db = database();
            let id = dark_mode(&db);
            let due = batch(&db).unwrap();
            let mut read = read_reply(&due, reply(json!([{"chat":"n1","with":"t1","sure":true,"here":"docs dark mode","there":"Docs dark mode"}])));
            change(&db, &id);
            assert!(check_of(&db, &mut Subjects::default(), &mut read).unwrap().is_none(), "{what}");
        }
    }

    #[test]
    fn two_new_chats_that_name_each_other_are_checked_once() {
        let db = database();
        on(&db);
        chat_saying(&db, "a", "Dark mode for the docs", 23, "add a dark theme to the docs site");
        chat_saying(&db, "b", "White code blocks", 24, "the code blocks are still white in docs dark mode");
        chat_saying(&db, "c", "Something else", 24, "rename the settings page");
        let due = batch(&db).unwrap();
        let at = |chat: &str| format!("n{}", due.chats.iter().position(|other| other == chat).unwrap() + 1);
        let mut read = read_reply(&due, reply(json!([
            {"chat":at("a"),"with":at("b"),"sure":true,"here":"Dark mode for the docs","there":"docs dark mode"},
            {"chat":at("b"),"with":at("a"),"sure":true,"here":"docs dark mode","there":"Dark mode for the docs"},
            {"chat":at("c"),"with":null},
        ])));
        let check = check_of(&db, &mut Subjects::default(), &mut read).unwrap().unwrap();
        assert_eq!((check.pairs.len(), check.pairs[0].len(), check.prompt.matches("<pair ").count()), (1, 2, 1));
        confirm(&mut read, &check, Ok(Generation { text: r#"{"checks":[{"pair":"p1","verdict":"different"}]}"#.into(), ..Generation::default() }));
        assert!(read.decisions.len() == 3 && read.decisions.iter().all(|decision| decision.with.is_none()));
        assert!(check_of(&db, &mut Subjects::default(), &mut read).unwrap().is_none(), "nothing proposed, nothing to check");
    }

    #[test]
    fn a_day_has_a_limit_and_a_batch_has_a_size() {
        let db = database();
        on(&db);
        for number in 0..12 {
            chat_saying(&db, &format!("c{number}"), &format!("Work {number}"), 24, &format!("do the thing called {number}"));
        }
        let due = batch(&db).unwrap();
        assert_eq!(due.chats.len(), MAX_BATCH);
        assert_eq!(due.prompt.matches("<conversation id=\"l").count(), 4, "the rest are still candidates");
        chat_saying(&db, "spent", "Spent", 1, "x");
        for number in 0..MAX_READS_A_DAY - 3 {
            let id = format!("s{number}");
            chat_saying(&db, &id, "Spent", 1, "long gone");
            db.execute("INSERT INTO trail_placements(session_id,outcome,read_at) VALUES(?1,'none','2026-12-25T10:00:00Z')", params![id]).unwrap();
        }
        assert_eq!(batch(&db).unwrap().chats.len(), 3);
    }

    #[test]
    fn a_read_is_paid_for_once_and_shared_between_its_chats() {
        let db = database();
        on(&db);
        chat_saying(&db, "a", "One", 23, "first thing to do");
        chat_saying(&db, "b", "Two", 24, "second thing to do");
        answer(&db, json!([{"chat":"n1","with":null},{"chat":"n2","with":null}]));
        let (tokens, spend): (i64, i64) = db.query_row("SELECT SUM(tokens), SUM(spend_microusd) FROM trail_placements", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((tokens, spend), (80, 160));
    }
}
