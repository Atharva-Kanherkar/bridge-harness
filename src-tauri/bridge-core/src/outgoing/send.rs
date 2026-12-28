//! Durable, one-use approvals. No network I/O happens while the database is held.
use bridge_protocol::messages::{OutgoingMessage, OutgoingState};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::BridgeError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Target {
    Slack {
        channel: String,
        thread: Option<String>,
        label: String,
        server: String,
        harness: String,
        send_arguments: serde_json::Value,
        upload_arguments: Option<serde_json::Value>,
        complete_arguments: Option<serde_json::Value>,
    },
    /// The person's own bot, connected in Settings, posts it.
    SlackBot {
        team: String,
        workspace: String,
        bot: String,
        channel: String,
        thread: Option<String>,
        label: String,
    },
    Github {
        host: String,
        repo: String,
        number: u64,
        comment_id: Option<u64>,
    },
}

impl Target {
    pub(crate) fn post_effect(&self, text: &str) -> String {
        match self {
            Self::Slack {
                label,
                channel,
                thread,
                ..
            } => format!(
                "Send to Slack · {label} ({channel}){}:\n{text}",
                thread
                    .as_ref()
                    .map(|ts| format!(" · thread {ts}"))
                    .unwrap_or_default()
            ),
            Self::SlackBot { .. } => format!("Send to {}:\n{text}", self.bot_place()),
            _ => "Unsupported connector destination".into(),
        }
    }

    fn bot_place(&self) -> String {
        let Self::SlackBot { workspace, bot, thread, label, .. } = self else { return String::new() };
        let thread = if thread.is_some() { " · in a thread" } else { "" };
        format!("Slack · {workspace} · {label}{thread} · posted by @{bot}")
    }

    /// The `app.event` a successful send records: a summary naming the
    /// destination and a payload of `{family, destination}`. The message text
    /// is never part of it.
    pub(crate) fn app_event(&self) -> (String, serde_json::Value) {
        let (family, destination, summary) = match self {
            Self::Slack { channel, thread, label, .. } | Self::SlackBot { channel, thread, label, .. } => {
                let label: String = label.trim().chars().take(200).collect();
                let summary = if thread.is_some() {
                    format!("Replied in a Slack thread in {label}")
                } else if matches!(channel.as_bytes().first(), Some(b'U' | b'W')) {
                    format!("Sent a Slack direct message to {label}")
                } else {
                    format!("Sent a Slack message to {label}")
                };
                ("slack", label, summary)
            }
            Self::Github { repo, number, .. } => {
                let destination = format!("{repo}#{number}");
                let summary = format!("Posted a GitHub comment on {destination}");
                ("github", destination, summary)
            }
        };
        (summary, serde_json::json!({"family": family, "destination": destination}))
    }

    pub fn effect(&self, item: &OutgoingMessage) -> String {
        let destination = match self {
            Self::Slack {
                channel,
                thread,
                label,
                ..
            } => format!(
                "Slack · {label} ({channel}){}",
                thread
                    .as_ref()
                    .map(|ts| format!(" · thread {ts}"))
                    .unwrap_or_default()
            ),
            Self::SlackBot { .. } => self.bot_place(),
            Self::Github {
                host,
                repo,
                number,
                comment_id,
            } => format!(
                "GitHub · {host}/{repo}#{number}{}",
                comment_id
                    .map(|id| format!(" · reply to {id}"))
                    .unwrap_or_default()
            ),
        };
        let images = item
            .attachments
            .iter()
            .map(|image| {
                format!(
                    "\nImage: {} ({} bytes, SHA-256 {})",
                    image.name, image.bytes, image.sha256
                )
            })
            .collect::<String>();
        let caution = item.last_error.as_ref()
            .map(|error| format!("\n\nPrevious attempt: {error}\nCheck the destination before approving another send."))
            .unwrap_or_default();
        format!(
            "Send to {destination}:\n\n{}{images}{caution}",
            item.rendered
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub remote_ref: String,
    pub permalink: String,
}

pub fn install_store(db: &Connection) -> Result<(), BridgeError> {
    for column in ["remote_ref", "permalink", "sent_at", "last_error"] {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('outgoing_messages') WHERE name=?1)",
            [column],
            |r| r.get(0),
        )?;
        if !exists {
            db.execute_batch(&format!(
                "ALTER TABLE outgoing_messages ADD COLUMN {column} TEXT;"
            ))?;
        }
    }
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS outgoing_send_approvals (
        token TEXT PRIMARY KEY,
        outgoing_id TEXT NOT NULL UNIQUE REFERENCES outgoing_messages(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        digest TEXT NOT NULL,
        target TEXT NOT NULL,
        created_at TEXT NOT NULL
    );",
    )?;
    Ok(())
}

pub fn invalidate(db: &Connection, id: &str) -> Result<(), BridgeError> {
    db.execute(
        "DELETE FROM outgoing_send_approvals WHERE outgoing_id=?1",
        [id],
    )?;
    Ok(())
}

pub fn editable(db: &Connection, id: &str, revision: u32) -> Result<OutgoingMessage, BridgeError> {
    let item = super::current(db, id, Some(revision))?;
    if matches!(
        item.destination,
        bridge_protocol::messages::OutgoingDestination::Clipboard { .. }
    ) {
        return Err(BridgeError::Invalid("this destination is copy only".into()));
    }
    if item.format == bridge_protocol::messages::OutgoingFormat::SlackMarkdown
        && item.rendered.chars().count() > bridge_protocol::messages::SLACK_MAX_ELEMENT_CHARS
    {
        return Err(BridgeError::Invalid(
            "Slack accepts at most 5,000 characters; shorten the message before sending".into(),
        ));
    }
    Ok(item)
}

fn digest(item: &OutgoingMessage, target: &Target) -> Result<String, BridgeError> {
    let payload = serde_json::to_vec(&(
        &item.id,
        item.revision,
        &item.destination,
        &item.body,
        &item.rendered,
        &item.attachments,
        target,
    ))
    .map_err(|e| BridgeError::Invalid(e.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(payload)))
}

pub fn offer(
    db: &Connection,
    item: &OutgoingMessage,
    target: &Target,
    now: &str,
) -> Result<String, BridgeError> {
    let current = editable(db, &item.id, item.revision)?;
    if &current != item {
        return Err(BridgeError::Invalid(
            "the draft changed while its destination was being resolved".into(),
        ));
    }
    let token = uuid::Uuid::new_v4().to_string();
    db.execute("INSERT INTO outgoing_send_approvals(token,outgoing_id,revision,digest,target,created_at) VALUES(?1,?2,?3,?4,?5,?6)
        ON CONFLICT(outgoing_id) DO UPDATE SET token=excluded.token,revision=excluded.revision,digest=excluded.digest,target=excluded.target,created_at=excluded.created_at",
        params![token, item.id, item.revision, digest(item, target)?, serde_json::to_string(target).map_err(|e| BridgeError::Invalid(e.to_string()))?, now])?;
    Ok(token)
}

/// The caller holds the shared database mutex across validation and the atomic
/// state claim. The SQL predicate also protects against other database writers.
pub fn claim(
    db: &Connection,
    id: &str,
    revision: u32,
    token: &str,
    now: &str,
) -> Result<(OutgoingMessage, Target), BridgeError> {
    let item = editable(db, id, revision)?;
    let approval: Option<(u32, String, String, String)> = db.query_row(
        "SELECT revision,digest,target,created_at FROM outgoing_send_approvals WHERE token=?1 AND outgoing_id=?2", params![token, id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()?;
    let (approved_revision, expected, target, created_at) = approval.ok_or_else(|| {
        BridgeError::Invalid(
            "review this message before sending; the approval is missing or expired".into(),
        )
    })?;
    let target: Target =
        serde_json::from_str(&target).map_err(|e| BridgeError::Invalid(e.to_string()))?;
    let age = chrono::DateTime::parse_from_rfc3339(now)
        .ok()
        .zip(chrono::DateTime::parse_from_rfc3339(&created_at).ok())
        .map(|(now, then)| (now - then).num_seconds());
    if approved_revision != revision
        || expected != digest(&item, &target)?
        || !age.is_some_and(|age| (0..600).contains(&age))
    {
        invalidate(db, id)?;
        return Err(BridgeError::Invalid(
            "this approval no longer matches the draft; review it again".into(),
        ));
    }
    // Pin all image bytes again before any outward effect.
    for attachment in &item.attachments {
        super::attachments::read(attachment).map_err(BridgeError::Invalid)?;
    }
    let claimed = db.execute("UPDATE outgoing_messages SET state='sending',last_error=NULL,updated_at=?3 WHERE id=?1 AND revision=?2 AND state IN ('draft','copied','failed')", params![id, revision, now])?;
    if claimed != 1 {
        return Err(BridgeError::Invalid(
            "this message is already sending or sent".into(),
        ));
    }
    invalidate(db, id)?;
    Ok((super::get(db, id)?.expect("claimed row"), target))
}

/// A receipt means the outward effect happened. Even a later image-sharing
/// failure retains that receipt and cannot turn a retry into a second text post.
pub fn finish(
    db: &Connection,
    id: &str,
    revision: u32,
    receipt: Option<&Receipt>,
    error: Option<&str>,
    now: &str,
) -> Result<OutgoingMessage, BridgeError> {
    let state = if receipt.is_some() { "sent" } else { "failed" };
    let count = db.execute("UPDATE outgoing_messages SET state=?3,remote_ref=?4,permalink=?5,sent_at=?6,last_error=?7,updated_at=?8 WHERE id=?1 AND revision=?2 AND state='sending'",
        params![id, revision, state, receipt.map(|r| &r.remote_ref), receipt.map(|r| &r.permalink), receipt.map(|_| now), error, now])?;
    if count != 1 {
        return Err(BridgeError::Invalid(
            "the send outcome could not be saved; check the destination before retrying".into(),
        ));
    }
    Ok(super::get(db, id)?.expect("finished row"))
}

pub fn deny(db: &Connection, id: &str, token: Option<&str>) -> Result<(), BridgeError> {
    if let Some(token) = token {
        db.execute(
            "DELETE FROM outgoing_send_approvals WHERE outgoing_id=?1 AND token=?2",
            params![id, token],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_protocol::messages::OutgoingDestination;
    const NOW: &str = "2026-11-13T12:00:00Z";
    fn draft(db: &Connection) -> OutgoingMessage {
        super::super::create_draft(
            db,
            "s",
            OutgoingDestination::GithubComment {
                repo: "o/r".into(),
                number: 1,
            },
            "hello",
            "why",
            &[],
            NOW,
        )
        .unwrap()
    }
    fn target() -> Target {
        Target::Github {
            host: "github.com".into(),
            repo: "o/r".into(),
            number: 1,
            comment_id: None,
        }
    }
    #[test]
    fn missing_forged_stale_and_replayed_approvals_never_claim() {
        let db = super::super::tests::store();
        let item = draft(&db);
        assert!(claim(&db, &item.id, 1, "forged", NOW).is_err());
        let token = offer(&db, &item, &target(), NOW).unwrap();
        super::super::update(&db, &item.id, 1, Some("changed"), false, None, NOW).unwrap();
        assert!(claim(&db, &item.id, 1, &token, NOW).is_err());
        assert!(claim(&db, &item.id, 2, &token, NOW).is_err());
        let item = super::super::get(&db, &item.id).unwrap().unwrap();
        let token = offer(&db, &item, &target(), NOW).unwrap();
        assert_eq!(
            claim(&db, &item.id, 2, &token, NOW).unwrap().0.state,
            OutgoingState::Sending
        );
        assert!(claim(&db, &item.id, 2, &token, NOW).is_err());
        assert!(super::super::discard(&db, &item.id, NOW).is_err());
    }
    #[test]
    fn failed_sends_need_fresh_approval_and_sent_receipts_are_immutable() {
        let db = super::super::tests::store();
        let item = draft(&db);
        let token = offer(&db, &item, &target(), NOW).unwrap();
        claim(&db, &item.id, 1, &token, NOW).unwrap();
        let failed = finish(&db, &item.id, 1, None, Some("offline"), NOW).unwrap();
        assert_eq!(failed.state, OutgoingState::Failed);
        assert_eq!(failed.last_error.as_deref(), Some("offline"));
        assert!(claim(&db, &item.id, 1, &token, NOW).is_err());
        let token = offer(&db, &failed, &target(), NOW).unwrap();
        claim(&db, &item.id, 1, &token, NOW).unwrap();
        let receipt = Receipt {
            remote_ref: "12".into(),
            permalink: "https://github.com/o/r/issues/1#issuecomment-12".into(),
        };
        let sent = finish(
            &db,
            &item.id,
            1,
            Some(&receipt),
            Some("image sharing failed"),
            NOW,
        )
        .unwrap();
        assert_eq!(sent.state, OutgoingState::Sent);
        assert_eq!(sent.permalink.as_deref(), Some(receipt.permalink.as_str()));
        assert_eq!(sent.last_error.as_deref(), Some("image sharing failed"));
        assert_eq!(
            super::super::count_for_session(&db, "s").unwrap(),
            0,
            "sent items free the draft cap"
        );
        super::super::clone_for_fork(&db, "s", "fork", &[item.id.clone()], NOW).unwrap();
        let copy = super::super::list(&db, "fork").unwrap().pop().unwrap();
        assert_eq!(copy.permalink, sent.permalink);
        assert_eq!(copy.state, OutgoingState::Sent);
        assert!(offer(&db, &copy, &target(), NOW).is_err());
        assert!(super::super::update(&db, &item.id, 1, Some("again"), false, None, NOW).is_err());
        assert!(offer(&db, &sent, &target(), NOW).is_err());
    }
    #[test]
    fn an_in_flight_fork_is_editable_and_copy_clears_a_previous_failure() {
        let db = super::super::tests::store();
        let item = draft(&db);
        let token = offer(&db, &item, &target(), NOW).unwrap();
        claim(&db, &item.id, 1, &token, NOW).unwrap();
        super::super::clone_for_fork(&db, "s", "fork", &[item.id.clone()], NOW).unwrap();
        let copy = super::super::list(&db, "fork").unwrap().pop().unwrap();
        assert_eq!(copy.state, OutgoingState::Draft);
        super::super::update(&db, &copy.id, 1, Some("fork text"), false, None, NOW).unwrap();
        super::super::discard(&db, &copy.id, NOW).unwrap();
        assert_eq!(super::super::count_for_session(&db, "fork").unwrap(), 0);
        assert_eq!(
            super::super::get(&db, &item.id).unwrap().unwrap().state,
            OutgoingState::Sending
        );
        finish(&db, &item.id, 1, None, Some("offline"), NOW).unwrap();
        let (_, copied) = super::super::copy(&db, &item.id, 1, NOW).unwrap();
        assert_eq!(copied.state, OutgoingState::Copied);
        assert!(copied.last_error.is_none());
    }

    #[test]
    fn expiry_denial_discard_and_payload_tampering_invalidate_approval() {
        let db = super::super::tests::store();
        let item = draft(&db);
        let token = offer(&db, &item, &target(), NOW).unwrap();
        assert!(claim(&db, &item.id, 1, &token, "2026-11-13T12:10:00Z").is_err());
        let token = offer(&db, &item, &target(), NOW).unwrap();
        deny(&db, &item.id, Some(&token)).unwrap();
        assert!(claim(&db, &item.id, 1, &token, NOW).is_err());
        let token = offer(&db, &item, &target(), NOW).unwrap();
        db.execute(
            "UPDATE outgoing_messages SET rendered='tampered' WHERE id=?1",
            [&item.id],
        )
        .unwrap();
        assert!(claim(&db, &item.id, 1, &token, NOW).is_err());
        super::super::discard(&db, &item.id, NOW).unwrap();
        assert!(claim(&db, &item.id, 1, &token, NOW).is_err());
    }
    #[test]
    fn image_changes_after_review_are_refused_before_claiming() {
        let db = super::super::tests::store();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("image.png");
        std::fs::write(&path, super::super::attachments::tests::PNG).unwrap();
        let item = super::super::create_draft(
            &db,
            "s",
            OutgoingDestination::SlackChannel {
                channel: "C123".into(),
            },
            "text",
            "why",
            &[path.to_string_lossy().into_owned()],
            NOW,
        )
        .unwrap();
        let token = offer(&db, &item, &target(), NOW).unwrap();
        std::fs::write(
            path,
            [super::super::attachments::tests::PNG, b"changed"].concat(),
        )
        .unwrap();
        assert!(claim(&db, &item.id, 1, &token, NOW).is_err());
        assert_eq!(
            super::super::get(&db, &item.id).unwrap().unwrap().state,
            OutgoingState::Draft
        );
    }

    #[test]
    fn migration_is_additive_and_idempotent() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=OFF;").unwrap();
        super::super::install_store(&db).unwrap();
        db.execute("INSERT INTO outgoing_messages(id,session_id,destination,body,rendered,state,reason,created_at,updated_at) VALUES('old','s','{\"kind\":\"clipboard\",\"format\":\"plain\"}','hi','hi','draft','r','now','now')", []).unwrap();
        install_store(&db).unwrap();
        install_store(&db).unwrap();
        let old = super::super::get(&db, "old").unwrap().unwrap();
        assert_eq!(old.body, "hi");
        assert!(old.permalink.is_none());
    }
}

/// The orchestration seam is shared by the real provider and offline tests.
/// Resolver has read authority only; executor is reached after a durable claim.
/// Log a send that already happened: the `outgoing.sent` audit entry, and
/// beside it in the same transaction the app event memory may learn from.
fn log_sent(db: &Connection, item: &OutgoingMessage, id: &str, revision: u32, target: &Target) -> Result<(), BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let head: Option<String> = transaction
        .query_row(
            "SELECT active_entry_id FROM session_heads WHERE session_id=?1",
            [&item.session_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    crate::store::append_session_entry_tx(
        &transaction,
        &item.session_id,
        head.as_deref(),
        "outgoing.sent",
        &serde_json::json!({"id":id,"revision":revision,"family":if matches!(target, Target::Slack { .. } | Target::SlackBot { .. }) {"slack"} else {"github"},"remoteRef":item.remote_ref,"permalink":item.permalink}),
        None,
        "excluded",
        Some(0),
    )?;
    // What memory may learn from: where the person sends, never what they
    // wrote. Off or refused, the audit entry above still commits.
    let (summary, payload) = target.app_event();
    if let Err(error) = crate::apps::events::record_tx(&transaction, &item.session_id, "outgoing", "outgoing.sent", &summary, payload) {
        eprintln!("[outgoing] sent, but the app event was refused: {error}");
    }
    transaction.commit()?;
    Ok(())
}

pub(crate) fn run(
    core: &std::sync::Arc<crate::runtime::BridgeCore>,
    id: &str,
    revision: u32,
    approved: Option<bool>,
    token: Option<&str>,
    resolve: impl FnOnce(&OutgoingMessage) -> Result<Target, String>,
    execute: impl FnOnce(&OutgoingMessage, &Target) -> Result<(Receipt, Option<String>), String>,
) -> Result<bridge_protocol::messages::SendOutgoingResult, BridgeError> {
    use bridge_protocol::messages::SendOutgoingResult as R;
    let now = || chrono::Utc::now().to_rfc3339();
    if approved == Some(false) {
        deny(&core.db.lock().unwrap(), id, token)?;
        return Ok(R::Refused {
            detail: "Sending cancelled".into(),
        });
    }
    let mut executed = false;
    let outcome = (|| {
        if approved != Some(true) {
            let item = editable(&core.db.lock().unwrap(), id, revision)?;
            let target = resolve(&item).map_err(BridgeError::Invalid)?;
            let token = offer(&core.db.lock().unwrap(), &item, &target, &now())?;
            return Ok(R::ApprovalRequired {
                effect: target.effect(&item),
                rendered: item.rendered.clone(),
                approval_token: token,
                item,
            });
        }
        let token = token.ok_or_else(|| {
            BridgeError::Invalid("review this message before sending; approval is required".into())
        })?;
        let key = format!("outgoing:{id}:{revision}");
        if !core.connector_poller.begin_action(&key) {
            return Err(BridgeError::Invalid(
                "this message is already sending".into(),
            ));
        }
        struct Guard<'a>(&'a crate::connector_runs_live::ConnectorPoller, String);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.0.finish_action(&self.1);
            }
        }
        let _guard = Guard(&core.connector_poller, key);
        let (item, target) = claim(&core.db.lock().unwrap(), id, revision, token, &now())?;
        core.events
            .publish(crate::events::CoreEvent::OutgoingChanged {
                session_id: item.session_id.clone(),
                id: item.id.clone(),
            });
        executed = true;
        let result = execute(&item, &target);
        let (receipt, error) = match &result {
            Ok((receipt, warning)) => (Some(receipt), warning.clone()),
            Err(error) => (None, Some(format!("{error}\nCheck the destination before retrying; the message may already have been posted."))),
        };
        let error = error.as_deref();
        // Commit the provider outcome first. Transcript logging is optional and
        // must never roll back a receipt for an effect that already happened.
        let item = {
            let db = core.db.lock().unwrap();
            let saved = finish(&db, id, revision, receipt, error, &now());
            // A transient storage error deserves one more attempt with no
            // forest transaction involved. Never execute the provider again.
            let item = saved.or_else(|_| finish(&db, id, revision, receipt, error, &now()))?;
            if receipt.is_some() {
                if let Err(error) = log_sent(&db, &item, id, revision, &target) {
                    eprintln!("[outgoing] receipt saved, but transcript logging failed: {error}");
                }
            }
            item
        };
        core.events
            .publish(crate::events::CoreEvent::OutgoingChanged {
                session_id: item.session_id.clone(),
                id: item.id.clone(),
            });
        Ok(if item.state == OutgoingState::Sent {
            R::Sent { item }
        } else {
            R::Failed { item }
        })
    })();
    match outcome {
        Err(BridgeError::Invalid(detail)) if !executed => Ok(R::Refused { detail }),
        other => other,
    }
}

/// Recover after a process restart or an abandoned executor. A live action,
/// however slow, keeps its claim and cannot be mistaken for a failed send.
pub(crate) fn recover_interrupted(
    core: &std::sync::Arc<crate::runtime::BridgeCore>,
    session_id: &str,
) -> Result<(), BridgeError> {
    let recovered = {
        let db = core.db.lock().unwrap();
        let mut recovered = Vec::new();
        for item in super::list(&db, session_id)? {
            let key = format!("outgoing:{}:{}", item.id, item.revision);
            if item.state == OutgoingState::Sending
                && !core.connector_poller.action_in_progress(&key)
            {
                // A crash can land between claiming the row and consuming
                // its token. Recovery must revoke that leftover approval.
                invalidate(&db, &item.id)?;
                let item = finish(&db, &item.id, item.revision, None,
                    Some("Sending was interrupted. Check the destination before retrying; the message may already have been posted."),
                    &chrono::Utc::now().to_rfc3339())?;
                recovered.push(item);
            }
        }
        recovered
    };
    for item in recovered {
        core.events
            .publish(crate::events::CoreEvent::OutgoingChanged {
                session_id: item.session_id,
                id: item.id,
            });
    }
    Ok(())
}

fn github_host(
    core: &std::sync::Arc<crate::runtime::BridgeCore>,
    item: &OutgoingMessage,
) -> Result<String, String> {
    match core.session_workspace_root(&item.session_id) {
        Some(workspace) => core
            .github_surface
            .outgoing_host(&workspace)
            .map_err(|e| e.to_string()),
        // A folderless chat has no remote to infer. Show github.com explicitly
        // in the approval; it is never an invisible default.
        None => Ok("github.com".into()),
    }
}

pub fn resolve_target(
    core: &std::sync::Arc<crate::runtime::BridgeCore>,
    item: &OutgoingMessage,
) -> Result<Target, String> {
    use bridge_protocol::messages::OutgoingDestination as D;
    match &item.destination {
        D::GithubComment { repo, number } => Ok(Target::Github {
            host: github_host(core, item)?,
            repo: repo.clone(),
            number: *number,
            comment_id: None,
        }),
        D::GithubReviewReply {
            repo,
            number,
            comment_id,
        } => Ok(Target::Github {
            host: github_host(core, item)?,
            repo: repo.clone(),
            number: *number,
            comment_id: Some(*comment_id),
        }),
        D::SlackChannel { .. } | D::SlackThread { .. } | D::SlackDm { .. } => {
            super::slack::resolve_outgoing(core, item)
        }
        D::Clipboard { .. } => Err("this destination is copy only".into()),
    }
}

/// The approved Slack post as the connector layer's authorized action. Only
/// reached after `claim` matched the user's approval token for this exact text
/// and destination.
pub(crate) fn authorize_slack_post(
    item: &OutgoingMessage,
    target: &Target,
) -> Result<crate::connector_runs::AuthorizedAction, String> {
    let action = crate::connector_runs::ConnectorAction::Post {
        family: crate::connector_family::ConnectorFamily::Slack,
        target: target.clone(),
        text: item.rendered.clone(),
    };
    crate::connector_runs::authorize(
        action,
        Some(crate::connector_runs::ApprovalDecision::Approved),
        false,
        Ok(()),
    )
    .map_err(|e| e.detail())
}

pub fn execute_target(
    core: &std::sync::Arc<crate::runtime::BridgeCore>,
    item: &OutgoingMessage,
    target: &Target,
) -> Result<(Receipt, Option<String>), String> {
    match target {
        Target::Slack { .. } | Target::SlackBot { .. } => {
            let authorized = authorize_slack_post(item, target)?;
            super::slack::execute_outgoing(core, &authorized, item)
        }
        Target::Github {
            host,
            repo,
            number,
            comment_id,
        } => {
            use crate::github_surface::{GithubAction, GithubTarget};
            let action = match comment_id {
                Some(comment_id) => GithubAction::Reply {
                    number: *number,
                    comment_id: *comment_id,
                    body: item.rendered.clone(),
                },
                None => GithubAction::Comment {
                    target: GithubTarget::Issue,
                    number: *number,
                    body: item.rendered.clone(),
                },
            };
            core.github_surface
                .post_outgoing(host, repo, &action)
                .map_err(|e| e.to_string())
        }
    }
}

#[cfg(test)]
mod orchestration_tests {
    use super::*;
    use bridge_protocol::messages::{OutgoingDestination, SendOutgoingResult as R};
    use std::sync::Arc;

    fn fixture() -> (
        tempfile::TempDir,
        Arc<crate::runtime::BridgeCore>,
        OutgoingMessage,
    ) {
        let scratch = tempfile::tempdir().unwrap();
        let core = Arc::new(crate::runtime::BridgeCore::for_tests(scratch.path()));
        let item = {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO sessions(id,harness,label,status,metric_source,kind) VALUES('s','claude','Chat','idle','reported','chat')", []).unwrap();
            super::super::create_draft(
                &db,
                "s",
                OutgoingDestination::GithubComment {
                    repo: "o/r".into(),
                    number: 1,
                },
                "exact approved text",
                "why",
                &[],
                &chrono::Utc::now().to_rfc3339(),
            )
            .unwrap()
        };
        (scratch, core, item)
    }
    fn target(_: &OutgoingMessage) -> Result<Target, String> {
        Ok(Target::Github {
            host: "github.com".into(),
            repo: "o/r".into(),
            number: 1,
            comment_id: None,
        })
    }
    fn no_send(_: &OutgoingMessage, _: &Target) -> Result<(Receipt, Option<String>), String> {
        panic!("send must not run")
    }
    fn offered(core: &Arc<crate::runtime::BridgeCore>, item: &OutgoingMessage) -> String {
        let R::ApprovalRequired {
            approval_token,
            effect,
            ..
        } = run(core, &item.id, item.revision, None, None, target, no_send).unwrap()
        else {
            panic!("approval required")
        };
        assert!(effect.contains("o/r#1"));
        assert!(effect.contains(&item.rendered));
        approval_token
    }
    #[test]
    fn workspace_host_is_displayed_and_bound_in_the_approval() {
        let (scratch, core, item) = fixture();
        let workspace = scratch.path().join("checkout");
        std::fs::create_dir(&workspace).unwrap();
        for args in [
            vec!["init", "--quiet"],
            vec![
                "remote",
                "add",
                "origin",
                "https://github.enterprise.test/corp/api.git",
            ],
        ] {
            assert!(std::process::Command::new("git")
                .current_dir(&workspace)
                .args(args)
                .status()
                .unwrap()
                .success());
        }
        core.db
            .lock()
            .unwrap()
            .execute(
                "UPDATE sessions SET cwd=?1 WHERE id='s'",
                [workspace.to_str().unwrap()],
            )
            .unwrap();
        let selected = resolve_target(&core, &item).unwrap();
        assert!(
            matches!(&selected, Target::Github { host, .. } if host == "github.enterprise.test")
        );
        assert!(selected
            .effect(&item)
            .contains("github.enterprise.test/o/r#1"));
        let mut public = selected.clone();
        let Target::Github { host, .. } = &mut public else {
            unreachable!()
        };
        *host = "github.com".into();
        assert_ne!(
            digest(&item, &selected).unwrap(),
            digest(&item, &public).unwrap()
        );
    }

    #[test]
    fn approval_is_required_even_for_direct_approved_call_and_denial_never_sends() {
        let (_scratch, core, item) = fixture();
        assert!(matches!(
            run(&core, &item.id, 1, Some(true), None, target, no_send).unwrap(),
            R::Refused { .. }
        ));
        let token = offered(&core, &item);
        assert!(matches!(
            run(
                &core,
                &item.id,
                1,
                Some(false),
                Some(&token),
                target,
                no_send
            )
            .unwrap(),
            R::Refused { .. }
        ));
        assert!(matches!(
            run(
                &core,
                &item.id,
                1,
                Some(true),
                Some(&token),
                target,
                no_send
            )
            .unwrap(),
            R::Refused { .. }
        ));
        assert_eq!(
            super::super::get(&core.db.lock().unwrap(), &item.id)
                .unwrap()
                .unwrap()
                .state,
            OutgoingState::Draft
        );
    }
    #[test]
    fn send_claim_blocks_concurrent_attempt_and_receipt_commits_with_excluded_forest_event() {
        let (_scratch, core, item) = fixture();
        let token = offered(&core, &item);
        let mut events = core.events.subscribe();
        let result = run(
            &core,
            &item.id,
            1,
            Some(true),
            Some(&token),
            target,
            |sent, target| {
                assert_eq!(sent.body, item.body);
                assert_eq!(
                    target,
                    &Target::Github {
                        host: "github.com".into(),
                        repo: "o/r".into(),
                        number: 1,
                        comment_id: None
                    }
                );
                let duplicate = run(
                    &core,
                    &item.id,
                    1,
                    Some(true),
                    Some(&token),
                    super::orchestration_tests::target,
                    no_send,
                )
                .unwrap();
                assert!(matches!(duplicate, R::Refused { .. }));
                Ok((
                    Receipt {
                        remote_ref: "42".into(),
                        permalink: "https://github.com/o/r/issues/1#issuecomment-42".into(),
                    },
                    None,
                ))
            },
        )
        .unwrap();
        let R::Sent { item: sent } = result else {
            panic!("expected sent")
        };
        assert_eq!(sent.remote_ref.as_deref(), Some("42"));
        assert!(sent.sent_at.is_some());
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::OutgoingChanged { .. }
        ));
        assert!(matches!(
            events.try_recv().unwrap(),
            crate::events::CoreEvent::OutgoingChanged { .. }
        ));
        let db = core.db.lock().unwrap();
        let rows = forest_rows(&db);
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert_eq!((rows[0].1.as_str(), rows[0].2.as_str()), ("outgoing.sent", "excluded"));
        let (_, kind, visibility, parent, payload) = &rows[1];
        assert_eq!((kind.as_str(), visibility.as_str()), ("app.event", "hidden"));
        assert_eq!(parent.as_deref(), Some(rows[0].0.as_str()));
        assert_eq!(payload["appId"], "outgoing");
        assert_eq!(payload["type"], "outgoing.sent");
        assert_eq!(payload["summary"], "Posted a GitHub comment on o/r#1");
        assert_eq!(payload["payload"], serde_json::json!({"family": "github", "destination": "o/r#1"}));
        assert!(!payload.to_string().contains(&item.body), "the message text never enters the event");
    }

    type ForestRow = (String, String, String, Option<String>, serde_json::Value);

    fn forest_rows(db: &rusqlite::Connection) -> Vec<ForestRow> {
        db.prepare("SELECT id,kind,context_visibility,parent_entry_id,payload FROM session_entries WHERE session_id='s' ORDER BY sequence")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, serde_json::from_str(&r.get::<_, String>(4)?).unwrap())))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn sent_receipt(_: &OutgoingMessage, _: &Target) -> Result<(Receipt, Option<String>), String> {
        Ok((
            Receipt {
                remote_ref: "42".into(),
                permalink: "https://github.com/o/r/issues/1#issuecomment-42".into(),
            },
            None,
        ))
    }

    #[test]
    fn with_outgoing_off_a_send_logs_only_its_receipt() {
        let (_scratch, core, item) = fixture();
        let token = offered(&core, &item);
        crate::apps::registry::set_enabled(&core.db.lock().unwrap(), "outgoing", false, "now").unwrap();
        let result = run(&core, &item.id, 1, Some(true), Some(&token), target, sent_receipt).unwrap();
        assert!(matches!(result, R::Sent { .. }));
        let kinds: Vec<String> = forest_rows(&core.db.lock().unwrap()).into_iter().map(|row| row.1).collect();
        assert_eq!(kinds, ["outgoing.sent"]);
    }

    #[test]
    fn app_event_summaries_name_the_destination_only() {
        let slack = |channel: &str, thread: Option<&str>| Target::Slack {
            channel: channel.into(),
            thread: thread.map(Into::into),
            label: "#dev".into(),
            server: "slack".into(),
            harness: "claude".into(),
            send_arguments: serde_json::json!({}),
            upload_arguments: None,
            complete_arguments: None,
        };
        assert_eq!(slack("C123", None).app_event().0, "Sent a Slack message to #dev");
        assert_eq!(slack("C123", Some("1.2")).app_event().0, "Replied in a Slack thread in #dev");
        assert_eq!(slack("U123", None).app_event().0, "Sent a Slack direct message to #dev");
        assert_eq!(slack("C123", None).app_event().1, serde_json::json!({"family": "slack", "destination": "#dev"}));
    }
    #[test]
    fn forest_failure_cannot_erase_a_successful_send_receipt() {
        let (_scratch, core, item) = fixture();
        let token = offered(&core, &item);
        core.db.lock().unwrap().execute_batch(
            "CREATE TRIGGER reject_outgoing_audit BEFORE INSERT ON session_entries
             WHEN NEW.kind='outgoing.sent' BEGIN SELECT RAISE(ABORT,'injected audit failure'); END;"
        ).unwrap();
        let result = run(
            &core,
            &item.id,
            1,
            Some(true),
            Some(&token),
            target,
            |_, _| {
                Ok((
                    Receipt {
                        remote_ref: "42".into(),
                        permalink: "https://github.com/o/r/issues/1#issuecomment-42".into(),
                    },
                    None,
                ))
            },
        )
        .unwrap();
        assert!(matches!(result, R::Sent { .. }));
        let stored = super::super::get(&core.db.lock().unwrap(), &item.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.state, OutgoingState::Sent);
        assert_eq!(stored.remote_ref.as_deref(), Some("42"));
        assert!(matches!(
            run(
                &core,
                &item.id,
                1,
                Some(true),
                Some(&token),
                target,
                no_send
            )
            .unwrap(),
            R::Refused { .. }
        ));
    }

    #[test]
    fn abandoned_claim_recovers_but_a_live_executor_is_never_recovered() {
        let (_scratch, core, item) = fixture();
        let token = offered(&core, &item);
        let key = format!("outgoing:{}:1", item.id);
        assert!(core.connector_poller.begin_action(&key));
        claim(
            &core.db.lock().unwrap(),
            &item.id,
            1,
            &token,
            &chrono::Utc::now().to_rfc3339(),
        )
        .unwrap();
        let active = crate::api::list_outgoing(&core, "s")
            .unwrap()
            .items
            .pop()
            .unwrap();
        assert_eq!(active.state, OutgoingState::Sending);
        core.connector_poller.finish_action(&key);
        // Simulate a crash after the state claim but before token consumption.
        core.db.lock().unwrap().execute(
            "INSERT INTO outgoing_send_approvals(token,outgoing_id,revision,digest,target,created_at) VALUES(?1,?2,1,?3,?4,?5)",
            params![token, item.id, digest(&item, &target(&item).unwrap()).unwrap(), serde_json::to_string(&target(&item).unwrap()).unwrap(), chrono::Utc::now().to_rfc3339()],
        ).unwrap();

        let recovered = crate::api::list_outgoing(&core, "s")
            .unwrap()
            .items
            .pop()
            .unwrap();
        assert_eq!(recovered.state, OutgoingState::Failed);
        assert!(recovered
            .last_error
            .as_deref()
            .unwrap()
            .contains("Check the destination"));
        assert!(matches!(
            run(
                &core,
                &item.id,
                1,
                Some(true),
                Some(&token),
                target,
                no_send
            )
            .unwrap(),
            R::Refused { .. }
        ));
        let R::ApprovalRequired { effect, .. } =
            run(&core, &item.id, 1, None, None, target, no_send).unwrap()
        else {
            panic!("fresh approval required");
        };
        assert!(effect.contains("may already have been posted"));
        super::super::discard(
            &core.db.lock().unwrap(),
            &item.id,
            &chrono::Utc::now().to_rfc3339(),
        )
        .unwrap();
    }

    #[test]
    fn failed_send_is_retryable_only_after_fresh_review_and_edit_invalidates_dialog() {
        let (_scratch, core, item) = fixture();
        let token = offered(&core, &item);
        let failed = run(
            &core,
            &item.id,
            1,
            Some(true),
            Some(&token),
            target,
            |_, _| Err("offline".into()),
        )
        .unwrap();
        let R::Failed { item: failed } = failed else {
            panic!("expected failed")
        };
        assert!(failed.last_error.as_deref().unwrap().contains("offline"));
        assert!(failed
            .last_error
            .as_deref()
            .unwrap()
            .contains("Check the destination"));
        assert!(matches!(
            run(
                &core,
                &item.id,
                1,
                Some(true),
                Some(&token),
                target,
                no_send
            )
            .unwrap(),
            R::Refused { .. }
        ));
        let token = offered(&core, &failed);
        super::super::update(
            &core.db.lock().unwrap(),
            &item.id,
            1,
            Some("edited"),
            false,
            None,
            &chrono::Utc::now().to_rfc3339(),
        )
        .unwrap();
        assert!(matches!(
            run(
                &core,
                &item.id,
                1,
                Some(true),
                Some(&token),
                target,
                no_send
            )
            .unwrap(),
            R::Refused { .. }
        ));
    }
}
