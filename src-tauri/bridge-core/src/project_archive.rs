//! Archive a project with every chat in it, and bring it back.
//!
//! Soft, unlike `workspaces/archive_workspace`, which deletes every session in
//! a workspace and removes its folder as a worktree. Here each chat goes
//! through the chat archive ([`crate::api::archive_chat`]): it is stopped, its
//! history is kept, and its own worktree is reclaimed only when that is proven
//! safe. Then the project itself is marked archived, which takes it out of app
//! state. The project's folder is never touched.
//!
//! A chat archived this way carries the project's id in
//! `sessions.archived_with_workspace`, so restoring the project brings back
//! exactly those chats and not ones the person had archived on their own.

use crate::events::CoreEvent;
use crate::runtime::BridgeCore;
use crate::{store, BridgeError};
use bridge_protocol::messages as wire;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use std::sync::Arc;

/// The project's chats the sidebar lists: top level, not archived, not a
/// background run. Workers and side chats go with their root.
fn visible_chats(db: &Connection, workspace_id: &str) -> Result<Vec<String>, BridgeError> {
    let mut statement = db.prepare(&format!(
        "SELECT id FROM sessions
          WHERE workspace_id=?1 AND parent_session_id IS NULL AND archived_at IS NULL
            AND coalesce(kind,'direct') NOT IN ({})
          ORDER BY rowid",
        crate::chat_search::index::HIDDEN_KINDS_SQL
    ))?;
    let ids = statement
        .query_map([workspace_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

/// Refuse to start anything in an archived project. Callers hold the
/// workspace's operation lock, which [`archive_project`] marks under, so a
/// chat cannot slip in after the mark.
pub(crate) fn refuse_if_archived(db: &Connection, workspace_id: &str) -> Result<(), BridgeError> {
    let archived: Option<Option<String>> = db
        .query_row(
            "SELECT archived_at FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()?;
    if matches!(archived, Some(Some(_))) {
        return Err(BridgeError::Invalid(
            "This project is archived. Restore it from Settings > Archived chats to start a chat in it".into(),
        ));
    }
    Ok(())
}

/// A folder already held by an archived project cannot be connected again as
/// a new one; say which project and where it is, rather than a UNIQUE error.
pub(crate) fn refuse_folder_of_archived(
    db: &Connection,
    workspace_id: &str,
    path: &str,
) -> Result<(), BridgeError> {
    let held: Option<String> = db
        .query_row(
            "SELECT title FROM workspaces WHERE path=?1 AND id<>?2 AND archived_at IS NOT NULL",
            params![path, workspace_id],
            |row| row.get(0),
        )
        .optional()?;
    match held {
        Some(title) => Err(BridgeError::Invalid(format!(
            "That folder belongs to the archived project \"{title}\". Restore it from Settings > Archived chats"
        ))),
        None => Ok(()),
    }
}

/// Bring a chat's project back into view when the chat itself is restored.
/// Its sibling chats stay archived.
pub(crate) fn restore_project_of_chat_tx(db: &Connection, session_id: &str) -> Result<(), BridgeError> {
    let workspace: Option<String> = db
        .query_row(
            "SELECT w.id FROM sessions s JOIN workspaces w ON w.id=s.workspace_id
              WHERE s.id=?1 AND w.archived_at IS NOT NULL",
            [session_id],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(workspace) = workspace {
        db.execute("UPDATE workspaces SET archived_at=NULL WHERE id=?1", [&workspace])?;
        store::event(
            db,
            "user",
            "project.unarchived",
            &workspace,
            "Project returned to view because one of its chats was restored",
        )?;
    }
    Ok(())
}

/// An import that files a new, unarchived chat under an archived project
/// brings the project back, or the chat would land where nothing lists it.
pub(crate) fn restore_for_import(db: &Connection, workspace_id: &str) -> Result<(), BridgeError> {
    let restored = db.execute(
        "UPDATE workspaces SET archived_at=NULL WHERE id=?1 AND archived_at IS NOT NULL",
        [workspace_id],
    )?;
    if restored > 0 {
        store::event(
            db,
            "import",
            "project.unarchived",
            workspace_id,
            "Project returned to view because an imported chat was filed under it",
        )?;
    }
    Ok(())
}

pub fn archive_project(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<wire::ArchiveProjectResult, BridgeError> {
    let archived_at: Option<String> = core
        .try_db()?
        .query_row(
            "SELECT archived_at FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| BridgeError::Invalid("That project no longer exists".into()))?;
    if archived_at.is_some() {
        return Ok(wire::ArchiveProjectResult::default());
    }
    // A shell left running would outlive the project it belongs to with
    // nothing on screen to reach it; `archive_workspace` refuses the same way.
    if !crate::api::list_terminals(core, workspace_id).is_empty()
        || core
            .runtimes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(&format!("terminal:{workspace_id}"))
    {
        return Err(BridgeError::Invalid(
            "Close this project's terminals before archiving it".into(),
        ));
    }
    let mut result = wire::ArchiveProjectResult::default();
    let outcome = archive_chats_then_mark(core, workspace_id, &mut result);
    // Chats archived before a failure are archived: say so once either way.
    if result.archived_chats > 0 || outcome.is_ok() {
        core.events.publish(CoreEvent::StateChanged);
    }
    outcome.map(|()| result)
}

fn archive_chats_then_mark(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
    result: &mut wire::ArchiveProjectResult,
) -> Result<(), BridgeError> {
    // The chat archive stops processes and runs Git, so it cannot run under the
    // workspace lock. A chat started during the pass is caught by the check
    // under the lock and archived by the next pass; one that keeps arriving
    // means the person is racing the archive, and it stops there.
    for _ in 0..2 {
        let chats = {
            let db = core.try_db()?;
            visible_chats(&db, workspace_id)?
        };
        for chat in &chats {
            let archived = crate::api::archive_chat_quietly(core, chat, Some(workspace_id))?;
            result.archived_chats += 1;
            result.bytes_freed += archived.bytes_freed;
            if archived.worktree_detail.is_some() {
                result.worktrees_kept += 1;
            }
        }
        let operation = core.workspace_operation(workspace_id);
        let _operation = crate::runtime::lock_operation(&operation);
        let db = core.try_db()?;
        if !visible_chats(&db, workspace_id)?.is_empty() {
            continue;
        }
        let tx = db.unchecked_transaction()?;
        tx.execute(
            "UPDATE workspaces SET archived_at=?2 WHERE id=?1 AND archived_at IS NULL",
            params![workspace_id, Utc::now().to_rfc3339()],
        )?;
        store::event(
            &tx,
            "user",
            "project.archived",
            workspace_id,
            &format!(
                "Project archived with {} chat(s); history kept, folder untouched, {} worktree(s) kept",
                result.archived_chats, result.worktrees_kept
            ),
        )?;
        tx.commit()?;
        return Ok(());
    }
    Err(BridgeError::Invalid(
        "A chat started in this project while it was being archived. Try again".into(),
    ))
}

pub fn unarchive_project(
    core: &Arc<BridgeCore>,
    workspace_id: &str,
) -> Result<wire::UnarchiveProjectResult, BridgeError> {
    let restored = {
        let db = core.try_db()?;
        let tx = db.unchecked_transaction()?;
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id=?1)",
            [workspace_id],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(BridgeError::Invalid("That project no longer exists".into()));
        }
        tx.execute(
            "UPDATE workspaces SET archived_at=NULL WHERE id=?1",
            [workspace_id],
        )?;
        let restored = tx.execute(
            "UPDATE sessions SET archived_at=NULL,archived_with_workspace=NULL
              WHERE archived_with_workspace=?1 AND archived_at IS NOT NULL",
            [workspace_id],
        )?;
        // A marker on a chat that is no longer archived means nothing now.
        tx.execute(
            "UPDATE sessions SET archived_with_workspace=NULL WHERE archived_with_workspace=?1",
            [workspace_id],
        )?;
        store::event(
            &tx,
            "user",
            "project.unarchived",
            workspace_id,
            &format!("Project restored with {restored} chat(s); no checkout restored or model started"),
        )?;
        tx.commit()?;
        restored
    };
    core.events.publish(CoreEvent::StateChanged);
    Ok(wire::UnarchiveProjectResult { restored_chats: restored as u32 })
}

pub fn list_archived_projects(db: &Connection) -> Result<wire::ArchivedProjectsResult, BridgeError> {
    let mut statement = db.prepare(
        "SELECT w.id,w.title,w.path,w.archived_at,
                (SELECT COUNT(*) FROM sessions s
                  WHERE s.archived_with_workspace=w.id AND s.archived_at IS NOT NULL)
           FROM workspaces w
          WHERE w.archived_at IS NOT NULL
          ORDER BY w.archived_at DESC, w.id",
    )?;
    let projects = statement
        .query_map([], |row| {
            Ok(wire::ArchivedProject {
                id: row.get(0)?,
                title: row.get(1)?,
                path: row.get(2)?,
                archived_at: row.get(3)?,
                chats: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(wire::ArchivedProjectsResult { projects })
}

#[cfg(test)]
mod tests;
