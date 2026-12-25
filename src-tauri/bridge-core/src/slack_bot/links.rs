//! Which Bridge chat belongs to which Slack conversation, what a channel may
//! read, who may ask, and the plans waiting for a click.

use super::event::Ask;
use crate::BridgeError;
use bridge_protocol::messages::{SlackChannelProject, SlackPerson};
use chrono::{DateTime, Duration, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};

/// Loose direct messages continue one chat until it rests this long.
const DIRECT_REST: Duration = Duration::hours(8);

pub(super) fn install(transaction: &Transaction<'_>) -> Result<(), BridgeError> {
    transaction.execute_batch(
        "CREATE TABLE IF NOT EXISTS slack_links (
            session_id TEXT PRIMARY KEY,
            channel TEXT NOT NULL,
            thread TEXT NOT NULL,
            direct INTEGER NOT NULL,
            team INTEGER NOT NULL,
            seen_ts TEXT,
            used_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_slack_links_place ON slack_links(channel, thread, team, used_at);
        CREATE TABLE IF NOT EXISTS slack_channels (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            project_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS slack_people (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS slack_plans (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('job','message')),
            session_id TEXT NOT NULL,
            channel TEXT NOT NULL,
            thread TEXT NOT NULL,
            team INTEGER NOT NULL,
            target TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'offered'
                CHECK (state IN ('offered','running','done','failed','stopped','replaced')),
            message_ts TEXT,
            job_session TEXT,
            outcome TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_slack_plans_session ON slack_plans(session_id, state);
        CREATE INDEX IF NOT EXISTS idx_slack_plans_job ON slack_plans(job_session);",
    )?;
    Ok(())
}

/// The chats stay as local history; nothing in Slack leads to them any more.
pub(super) fn clear(db: &Connection) -> Result<(), BridgeError> {
    db.execute_batch("DELETE FROM slack_links; DELETE FROM slack_channels; DELETE FROM slack_people; DELETE FROM slack_plans;")?;
    Ok(())
}

/// A Slack conversation and the chat that answers it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Link {
    pub session_id: String,
    pub channel: String,
    /// Empty for direct messages written outside a thread.
    pub thread: String,
    pub direct: bool,
    /// A teammate asks here, so the owner's personal data and subscription
    /// are out of reach.
    pub team: bool,
    /// The newest Slack message the chat has been given.
    pub seen_ts: Option<String>,
}

impl Link {
    /// Only the owner's own direct messages reach notes, memory and chats.
    pub fn personal(&self) -> bool {
        self.direct && !self.team
    }

    pub fn thread_ts(&self) -> Option<&str> {
        Some(self.thread.as_str()).filter(|thread| !thread.is_empty())
    }
}

const LINK: &str = "slack_links.session_id, channel, thread, direct, team, seen_ts";

fn link(row: &Row<'_>) -> rusqlite::Result<Link> {
    Ok(Link { session_id: row.get(0)?, channel: row.get(1)?, thread: row.get(2)?, direct: row.get(3)?, team: row.get(4)?, seen_ts: row.get(5)? })
}

pub(super) fn of_session(db: &Connection, session_id: &str) -> Result<Option<Link>, BridgeError> {
    Ok(db.query_row(&format!("SELECT {LINK} FROM slack_links WHERE session_id=?1"), [session_id], link).optional()?)
}

/// The chat of a conversation, unless the person deleted or archived it.
pub(super) fn find(db: &Connection, channel: &str, thread: &str, team: bool, now: DateTime<Utc>) -> Result<Option<Link>, BridgeError> {
    let found: Option<(Link, String)> = db
        .query_row(
            &format!(
                "SELECT {LINK}, used_at FROM slack_links JOIN sessions ON sessions.id=slack_links.session_id
                 WHERE channel=?1 AND thread=?2 AND team=?3 AND sessions.archived_at IS NULL ORDER BY used_at DESC LIMIT 1"
            ),
            params![channel, thread, team],
            |row| Ok((link(row)?, row.get(6)?)),
        )
        .optional()?;
    Ok(found
        .filter(|(_, used)| !thread.is_empty() || DateTime::parse_from_rfc3339(used).is_ok_and(|used| now.signed_duration_since(used) < DIRECT_REST))
        .map(|(link, _)| link))
}

pub(super) fn add(db: &Connection, link: &Link, now: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO slack_links(session_id,channel,thread,direct,team,seen_ts,used_at) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![link.session_id, link.channel, link.thread, link.direct, link.team, link.seen_ts, now.to_rfc3339()],
    )?;
    Ok(())
}

pub(super) fn seen(db: &Connection, session_id: &str, ts: &str, now: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_links SET seen_ts=?2, used_at=?3 WHERE session_id=?1", params![session_id, ts, now.to_rfc3339()])?;
    Ok(())
}

/// End the running direct-message chat, so the next message starts a new one.
pub(super) fn rest(db: &Connection, channel: &str, team: bool) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_links SET used_at='1970-01-01T00:00:00+00:00' WHERE channel=?1 AND thread='' AND team=?2", params![channel, team])?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
}

fn project(row: &Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project { id: row.get(0)?, name: row.get(1)?, path: row.get(2)? })
}

pub(super) fn projects(db: &Connection) -> Result<Vec<Project>, BridgeError> {
    Ok(db
        .prepare("SELECT id, name, path FROM projects ORDER BY name COLLATE NOCASE")?
        .query_map([], project)?
        .collect::<Result<_, _>>()?)
}

/// The projects a conversation may read: every one for the owner alone, the
/// channel's own for everybody else, none for a teammate's direct message.
pub(super) fn readable(db: &Connection, link: &Link) -> Result<Vec<Project>, BridgeError> {
    if link.personal() {
        return projects(db);
    }
    Ok(channel_project(db, &link.channel)?.into_iter().collect())
}

pub(super) fn channel_project(db: &Connection, channel: &str) -> Result<Option<Project>, BridgeError> {
    Ok(db
        .query_row(
            "SELECT projects.id, projects.name, projects.path FROM slack_channels JOIN projects ON projects.id=slack_channels.project_id
             WHERE slack_channels.id=?1",
            [channel],
            project,
        )
        .optional()?)
}

pub(super) fn channels(db: &Connection) -> Result<Vec<SlackChannelProject>, BridgeError> {
    Ok(db
        .prepare("SELECT id, name, project_id FROM slack_channels ORDER BY name COLLATE NOCASE")?
        .query_map([], |row| Ok(SlackChannelProject { id: row.get(0)?, name: row.get(1)?, project_id: row.get(2)? }))?
        .collect::<Result<_, _>>()?)
}

pub(super) fn set_channel(db: &Connection, channel: &str, name: &str, project: Option<&str>) -> Result<(), BridgeError> {
    match project {
        Some(project) => db.execute(
            "INSERT INTO slack_channels(id,name,project_id) VALUES(?1,?2,?3)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, project_id=excluded.project_id",
            params![channel, name, project],
        )?,
        None => db.execute("DELETE FROM slack_channels WHERE id=?1", [channel])?,
    };
    Ok(())
}

pub(super) fn people(db: &Connection) -> Result<Vec<SlackPerson>, BridgeError> {
    Ok(db
        .prepare("SELECT id, name FROM slack_people ORDER BY name COLLATE NOCASE")?
        .query_map([], |row| Ok(SlackPerson { id: row.get(0)?, name: row.get(1)? }))?
        .collect::<Result<_, _>>()?)
}

/// Whether a reply without a mention can be for the bot: it answered in that
/// thread before, and the writer may ask. One that mentions the bot arrives a
/// second time as a mention, and one that opens with a name is for that person.
pub(super) fn follows(db: &Connection, ask: &Ask, owner: Option<&str>, bot_user: &str) -> Result<bool, BridgeError> {
    if ask.shared || ask.text.contains(&format!("<@{bot_user}>")) || ask.text.trim_start().starts_with("<@") {
        return Ok(false);
    }
    let known = db.query_row("SELECT EXISTS(SELECT 1 FROM slack_links WHERE channel=?1 AND thread=?2)", params![ask.channel, ask.thread()], |row| row.get::<_, bool>(0))?;
    Ok(known && (owner == Some(ask.user.as_str()) || may_ask(db, &ask.user)?))
}

pub(super) fn may_ask(db: &Connection, user: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM slack_people WHERE id=?1)", [user], |row| row.get(0))?)
}

pub(super) fn add_person(db: &Connection, person: &SlackPerson) -> Result<(), BridgeError> {
    db.execute(
        "INSERT INTO slack_people(id,name) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
        params![person.id, person.name],
    )?;
    Ok(())
}

pub(super) fn remove_person(db: &Connection, user: &str) -> Result<(), BridgeError> {
    db.execute("DELETE FROM slack_people WHERE id=?1", [user])?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlanKind {
    /// Work in a new worktree of the project `target`, then a draft pull request.
    Job,
    /// A message to the Bridge chat `target`.
    Message,
}

/// Something the bot offered to do. It happens only after the owner's click.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    pub id: String,
    pub kind: PlanKind,
    /// The chat that proposed it.
    pub session_id: String,
    pub channel: String,
    pub thread: String,
    pub team: bool,
    pub target: String,
    pub title: String,
    pub body: String,
    pub state: String,
    pub message_ts: Option<String>,
    pub job_session: Option<String>,
}

const PLAN: &str = "id, kind, session_id, channel, thread, team, target, title, body, state, message_ts, job_session";

fn plan(row: &Row<'_>) -> rusqlite::Result<Plan> {
    let kind: String = row.get(1)?;
    Ok(Plan {
        id: row.get(0)?,
        kind: if kind == "job" { PlanKind::Job } else { PlanKind::Message },
        session_id: row.get(2)?,
        channel: row.get(3)?,
        thread: row.get(4)?,
        team: row.get(5)?,
        target: row.get(6)?,
        title: row.get(7)?,
        body: row.get(8)?,
        state: row.get(9)?,
        message_ts: row.get(10)?,
        job_session: row.get(11)?,
    })
}

fn one_plan(db: &Connection, condition: &str, value: &str) -> Result<Option<Plan>, BridgeError> {
    Ok(db.query_row(&format!("SELECT {PLAN} FROM slack_plans WHERE {condition} ORDER BY created_at DESC, rowid DESC LIMIT 1"), [value], plan).optional()?)
}

pub(super) fn plan_by_id(db: &Connection, id: &str) -> Result<Option<Plan>, BridgeError> {
    one_plan(db, "id=?1", id)
}

pub(super) fn plan_of_job(db: &Connection, job_session: &str) -> Result<Option<Plan>, BridgeError> {
    one_plan(db, "job_session=?1", job_session)
}

/// A plan the chat offered that Slack has not shown yet.
pub(super) fn unposted_plan(db: &Connection, session_id: &str) -> Result<Option<Plan>, BridgeError> {
    one_plan(db, "session_id=?1 AND state='offered' AND message_ts IS NULL", session_id)
}

/// Offer `plan`. An older offer of the same chat can no longer be approved.
pub(super) fn offer(db: &Connection, plan: &Plan, now: DateTime<Utc>) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_plans SET state='replaced' WHERE session_id=?1 AND state='offered'", [&plan.session_id])?;
    db.execute(
        "INSERT INTO slack_plans(id,kind,session_id,channel,thread,team,target,title,body,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![
            plan.id,
            if plan.kind == PlanKind::Job { "job" } else { "message" },
            plan.session_id,
            plan.channel,
            plan.thread,
            plan.team,
            plan.target,
            plan.title,
            plan.body,
            now.to_rfc3339()
        ],
    )?;
    Ok(())
}

pub(super) fn plan_posted(db: &Connection, id: &str, ts: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_plans SET message_ts=?2 WHERE id=?1", params![id, ts])?;
    Ok(())
}

/// Move a plan from `from` to `to`. False when somebody was first.
pub(super) fn step_plan(db: &Connection, id: &str, from: &str, to: &str) -> Result<bool, BridgeError> {
    Ok(db.execute("UPDATE slack_plans SET state=?3 WHERE id=?1 AND state=?2", params![id, from, to])? == 1)
}

pub(super) fn set_job(db: &Connection, id: &str, job_session: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_plans SET job_session=?2 WHERE id=?1", params![id, job_session])?;
    Ok(())
}

pub(super) fn set_outcome(db: &Connection, id: &str, outcome: &str) -> Result<(), BridgeError> {
    db.execute("UPDATE slack_plans SET outcome=?2 WHERE id=?1", params![id, outcome])?;
    Ok(())
}

/// Plans a stopped Bridge left running.
pub(super) fn running_plans(db: &Connection) -> Result<Vec<Plan>, BridgeError> {
    Ok(db.prepare(&format!("SELECT {PLAN} FROM slack_plans WHERE state='running' ORDER BY created_at"))?.query_map([], plan)?.collect::<Result<_, _>>()?)
}

/// What the last finished job of this chat came to, told to the chat once.
pub(super) fn take_outcomes(db: &Connection, session_id: &str) -> Result<Vec<String>, BridgeError> {
    let outcomes: Vec<String> = db
        .prepare("SELECT title || ': ' || outcome FROM slack_plans WHERE session_id=?1 AND outcome IS NOT NULL ORDER BY created_at")?
        .query_map([session_id], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    db.execute("UPDATE slack_plans SET outcome=NULL WHERE session_id=?1", [session_id])?;
    Ok(outcomes)
}
