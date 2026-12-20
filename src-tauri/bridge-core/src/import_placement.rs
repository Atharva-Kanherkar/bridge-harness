use crate::store;
use crate::BridgeError;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rules {
    pub bridge_dirs: Vec<PathBuf>,
    pub home: PathBuf,
    pub temp_dirs: Vec<PathBuf>,
}

pub(crate) fn default_temp_dirs() -> Vec<PathBuf> {
    if cfg!(test) {
        return Vec::new();
    }
    os_temp_dirs()
}

pub fn os_temp_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"].iter().map(PathBuf::from).collect();
    let temp = std::env::temp_dir();
    dirs.push(temp.canonicalize().unwrap_or(temp));
    dirs
}

impl Rules {
    pub fn new(data_dir: &Path, home: &Path) -> Self {
        let mut bridge_dirs = vec![data_dir.to_path_buf()];
        if let Ok(real) = data_dir.canonicalize() {
            if real != data_dir {
                bridge_dirs.push(real);
            }
        }
        Self { bridge_dirs, home: home.to_path_buf(), temp_dirs: default_temp_dirs() }
    }

    pub fn for_core(core: &crate::runtime::BridgeCore) -> Self {
        let data_dir = core.database_path.parent().map_or_else(|| PathBuf::from("."), Path::to_path_buf);
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        Self::new(&data_dir, &home)
    }

    pub fn is_bridge_folder(&self, cwd: &str) -> bool {
        let cwd = Path::new(cwd.trim());
        cwd.is_absolute() && (self.bridge_dirs.iter().any(|dir| cwd.starts_with(dir)) || in_a_bridge_data_folder(cwd))
    }

    pub fn is_bridge_claude_project(&self, slug: &str) -> bool {
        is_bridge_claude_project(slug, &self.bridge_dirs)
    }
}

pub fn is_bridge_claude_project(slug: &str, bridge_dirs: &[PathBuf]) -> bool {
    bridge_dirs.iter().map(|dir| claude_slug(dir)).any(|prefix| {
        slug == prefix || slug.strip_prefix(&prefix).is_some_and(|rest| rest.starts_with('-'))
    })
}

fn in_a_bridge_data_folder(cwd: &Path) -> bool {
    cwd.ancestors().skip(1).any(|ancestor| {
        let Some(name) = ancestor.file_name().and_then(|name| name.to_str()) else { return false };
        if name != "chats" && name != "worktrees" {
            return false;
        }
        let Some(data) = ancestor.parent() else { return false };
        if data.join("bridge.db").is_file() {
            return true;
        }
        if data.exists() {
            return false;
        }
        let next = cwd.strip_prefix(ancestor).ok().and_then(|rest| rest.components().next()).and_then(|part| part.as_os_str().to_str().map(str::to_owned));
        match (name, next.as_deref()) {
            ("chats", Some(run)) => run == "title-runs" || run == "note-runs" || uuid::Uuid::parse_str(run).is_ok_and(|id| id.hyphenated().to_string() == run),
            ("worktrees", Some(kind)) => kind == "orchestrators" || kind == "workers",
            _ => false,
        }
    })
}

pub fn claude_slug(path: &Path) -> String {
    path.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

pub fn is_slash_command(text: &str) -> bool {
    let text = text.trim();
    let Some(rest) = text.strip_prefix('/') else { return false };
    let name = rest.split_whitespace().next().unwrap_or_default();
    !name.is_empty()
        && name.len() <= 40
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'))
        && !text.contains('\n')
}

pub fn is_command_output(text: &str) -> bool {
    let text = text.trim_start();
    ["<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>"].iter().any(|tag| text.starts_with(tag))
}

pub fn is_command_run(messages: &[Value]) -> bool {
    command_run(messages.iter().map(|message| (message.get("kind").and_then(Value::as_str), message.get("text").and_then(Value::as_str))))
}

fn command_run<'a>(entries: impl Iterator<Item = (Option<&'a str>, Option<&'a str>)>) -> bool {
    let mut commands = 0;
    for (kind, text) in entries {
        let Some(text) = text.filter(|_| kind == Some("user.message")) else { return false };
        if is_slash_command(text) {
            commands += 1;
        } else if !is_command_output(text) {
            return false;
        }
    }
    commands > 0
}

pub fn is_background_candidate(payload: &Value, rules: &Rules) -> bool {
    let cwd = payload.get("cwd").and_then(Value::as_str).unwrap_or_default();
    let messages = payload.get("messages").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    rules.is_bridge_folder(cwd) || is_command_run(messages)
}

fn is_unsuitable(root: &Path, rules: &Rules) -> bool {
    if rules.temp_dirs.iter().any(|dir| root.starts_with(dir)) || rules.is_bridge_folder(&root.to_string_lossy()) || rules.home.starts_with(root) {
        return true;
    }
    match root.strip_prefix(&rules.home) {
        Ok(inside) => inside
            .components()
            .next()
            .is_some_and(|first| matches!(first, Component::Normal(name) if name.to_string_lossy().starts_with('.'))),
        Err(_) => false,
    }
}

pub fn project_folder(cwd: &str, rules: &Rules) -> Option<PathBuf> {
    let cwd = cwd.trim();
    if cwd.is_empty() || !Path::new(cwd).is_absolute() || rules.is_bridge_folder(cwd) {
        return None;
    }
    let mut folder = PathBuf::from(cwd);
    if !folder.is_dir() {
        let (repo, _) = cwd.split_once("/.claude/worktrees/")?;
        folder = PathBuf::from(repo);
        if !folder.is_dir() {
            return None;
        }
    }
    let folder = folder.canonicalize().unwrap_or(folder);
    let root = crate::git::main_worktree_root(&folder).map(|root| root.canonicalize().unwrap_or(root)).unwrap_or(folder);
    (!is_unsuitable(&root, rules)).then_some(root)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Placement {
    pub placed: usize,
    pub created: Vec<PathBuf>,
}

pub fn place(db: &crate::runtime::DbLock, rules: &Rules) -> Result<Placement, BridgeError> {
    let (folders, workspaces, projects) = {
        let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut statement = db.prepare(
            "SELECT cwd, MAX(archived_at IS NULL AND parent_session_id IS NULL) FROM sessions WHERE kind='imported' AND workspace_id IS NULL AND cwd IS NOT NULL AND trim(cwd) <> ''
             GROUP BY cwd",
        )?;
        let folders: Vec<(String, bool)> = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
        let mut statement = db.prepare("SELECT id, path FROM workspaces WHERE path IS NOT NULL AND trim(path) <> '' ORDER BY created_at, id")?;
        let mut workspaces: HashMap<PathBuf, String> = HashMap::new();
        for row in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
            let (id, path) = row?;
            workspaces.entry(PathBuf::from(path)).or_insert(id);
        }
        let mut statement = db.prepare("SELECT path FROM projects")?;
        let projects: HashSet<PathBuf> = statement.query_map([], |row| row.get::<_, String>(0))?.map(|path| path.map(PathBuf::from)).collect::<Result<_, _>>()?;
        (folders, workspaces, projects)
    };
    let mut plan: BTreeMap<PathBuf, Vec<String>> = BTreeMap::new();
    let mut live: HashSet<PathBuf> = HashSet::new();
    for (cwd, any_live) in folders {
        let own = PathBuf::from(cwd.trim());
        let target = if workspaces.contains_key(&own) {
            Some(own)
        } else {
            let real = own.canonicalize().ok();
            match real.filter(|real| workspaces.contains_key(real)) {
                Some(real) => Some(real),
                None => project_folder(&cwd, rules),
            }
        };
        if let Some(target) = target {
            if any_live {
                live.insert(target.clone());
            }
            plan.entry(target).or_default().push(cwd);
        }
    }
    plan.retain(|folder, _| workspaces.contains_key(folder) || projects.contains(folder) || live.contains(folder));
    let branches: HashMap<PathBuf, Option<String>> = plan
        .keys()
        .filter(|folder| !workspaces.contains_key(*folder))
        .map(|folder| (folder.clone(), crate::git::current_branch(folder)))
        .collect();
    let is_repo: HashMap<PathBuf, bool> = branches.keys().map(|folder| (folder.clone(), crate::git::main_worktree_root(folder).is_some())).collect();

    let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let transaction = db.unchecked_transaction()?;
    let now = Utc::now().to_rfc3339();
    let mut out = Placement::default();
    for (folder, cwds) in plan {
        let path = folder.to_string_lossy().into_owned();
        let existing: Option<String> = transaction
            .query_row("SELECT id FROM workspaces WHERE path=?1 ORDER BY created_at, id LIMIT 1", params![path], |row| row.get(0))
            .optional()?;
        let workspace = match existing {
            Some(id) => id,
            None => {
                let name = folder.file_name().map_or_else(|| path.clone(), |name| name.to_string_lossy().into_owned());
                let project_id: Option<String> = if is_repo.get(&folder).copied().unwrap_or(false) {
                    transaction.execute(
                        "INSERT OR IGNORE INTO projects(id,name,path,created_at) VALUES(?1,?2,?3,?4)",
                        params![uuid::Uuid::new_v4().to_string(), name, path, now],
                    )?;
                    transaction.query_row("SELECT id FROM projects WHERE path=?1", params![path], |row| row.get(0)).optional()?
                } else {
                    None
                };
                let id = uuid::Uuid::new_v4().to_string();
                transaction.execute(
                    "INSERT INTO workspaces(id,project_id,city,title,branch,path,status,created_at) VALUES(?1,?2,?3,?4,?5,?6,'idle',?7)",
                    params![id, project_id, name, name, branches.get(&folder).cloned().flatten(), path, now],
                )?;
                store::event(&transaction, "import", "workspace.created", &id, &format!("Made a project for imported chats in {name}"))?;
                out.created.push(folder.clone());
                id
            }
        };
        for cwd in cwds {
            let placed = transaction.execute(
                "UPDATE sessions SET workspace_id=?1 WHERE kind='imported' AND workspace_id IS NULL AND cwd=?2",
                params![workspace, cwd],
            )?;
            out.placed += placed;
            let visible: bool = placed > 0 && transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE workspace_id=?1 AND kind='imported' AND cwd=?2
                     AND archived_at IS NULL AND parent_session_id IS NULL)",
                params![workspace, cwd],
                |row| row.get(0),
            )?;
            if visible {
                crate::project_archive::restore_for_import(&transaction, &workspace)?;
            }
        }
    }
    transaction.commit()?;
    Ok(out)
}

const PURGE_BATCH: usize = 200;
const PURGE_PAUSE: std::time::Duration = std::time::Duration::from_millis(50);

const LIFTED_TRIGGERS: &[&str] = &["imported_session_entries_immutable_delete", "session_entries_ad_fts"];

#[track_caller]
fn held<T>(db: &crate::runtime::DbLock, longest: &mut std::time::Duration, work: impl FnOnce(&Connection) -> T) -> T {
    let db = db.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let started = std::time::Instant::now();
    let out = work(&db);
    *longest = (*longest).max(started.elapsed());
    out
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Purge {
    pub removed: usize,
    pub batches: usize,
    pub longest_hold: std::time::Duration,
}

pub fn purge_background(db: &crate::runtime::DbLock, rules: &Rules) -> Result<Purge, BridgeError> {
    let mut out = Purge::default();
    let doomed = background_sessions(db, rules, &mut out.longest_hold)?;
    if doomed.is_empty() {
        return Ok(out);
    }
    let families = held(db, &mut out.longest_hold, |db| families_of(db, &doomed))?;
    let search = search_rows_of(db, &families, &mut out.longest_hold)?;
    let natives = held(db, &mut out.longest_hold, |db| native_keys_of(db, &families))?;
    for (index, batch) in doomed.chunks(PURGE_BATCH).enumerate() {
        if index > 0 {
            std::thread::sleep(PURGE_PAUSE);
        }
        let ids: Vec<&str> = batch.iter().flat_map(|root| families.get(root).into_iter().flatten()).map(String::as_str).collect();
        let rows: Vec<i64> = ids.iter().flat_map(|id| search.get(*id).into_iter().flatten()).copied().collect();
        let keys: Vec<&str> = ids.iter().flat_map(|id| natives.get(*id).into_iter().flatten()).map(String::as_str).collect();
        out.removed += held(db, &mut out.longest_hold, |db| purge_batch(db, &ids, &rows, &keys))?;
        out.batches += 1;
    }
    Ok(out)
}

fn families_of(db: &Connection, doomed: &[String]) -> Result<HashMap<String, Vec<String>>, BridgeError> {
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    let mut statement = db.prepare(
        "SELECT id, parent_session_id FROM sessions WHERE kind='imported' AND parent_session_id IS NOT NULL",
    )?;
    for row in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
        let (id, parent) = row?;
        children.entry(parent).or_default().push(id);
    }
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for root in doomed {
        if out.contains_key(root) {
            continue;
        }
        let mut family = vec![root.clone()];
        let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::from([root.as_str()]);
        let mut next = 0;
        while next < family.len() {
            if let Some(kids) = children.get(&family[next]) {
                for kid in kids {
                    if seen.insert(kid.as_str()) {
                        family.push(kid.clone());
                    }
                }
            }
            next += 1;
        }
        out.insert(root.clone(), family);
    }
    Ok(out)
}

const SEARCH_STEP: i64 = 20_000;

fn search_rows_of(
    db: &crate::runtime::DbLock,
    families: &HashMap<String, Vec<String>>,
    longest: &mut std::time::Duration,
) -> Result<HashMap<String, Vec<i64>>, BridgeError> {
    let wanted: std::collections::HashSet<&str> = families.values().flatten().map(String::as_str).collect();
    let mut out: HashMap<String, Vec<i64>> = HashMap::new();
    let last: Option<i64> = held(db, longest, |db| -> Result<Option<i64>, BridgeError> {
        let exists: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='session_entry_fts')", [], |row| row.get(0))?;
        if !exists {
            return Ok(None);
        }
        Ok(db.query_row("SELECT max(rowid) FROM session_entry_fts", [], |row| row.get(0))?)
    })?;
    let Some(last) = last else { return Ok(out) };
    let mut from = 0;
    while from < last {
        held(db, longest, |db| -> Result<(), BridgeError> {
            let mut statement = db.prepare_cached("SELECT rowid, session_id FROM session_entry_fts WHERE rowid > ?1 AND rowid <= ?2")?;
            for row in statement.query_map(params![from, from + SEARCH_STEP], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)))? {
                let (rowid, session) = row?;
                if let Some(session) = session.filter(|session| wanted.contains(session.as_str())) {
                    out.entry(session).or_default().push(rowid);
                }
            }
            Ok(())
        })?;
        from += SEARCH_STEP;
    }
    Ok(out)
}

fn native_keys_of(db: &Connection, families: &HashMap<String, Vec<String>>) -> Result<HashMap<String, Vec<String>>, BridgeError> {
    let wanted: std::collections::HashSet<&str> = families.values().flatten().map(String::as_str).collect();
    let mut statement = db.prepare("SELECT native_key, session_id FROM import_native_sessions")?;
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for row in statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
        let (key, session) = row?;
        if wanted.contains(session.as_str()) {
            out.entry(session).or_default().push(key);
        }
    }
    Ok(out)
}

fn purge_batch(db: &Connection, ids: &[&str], search_rows: &[i64], native_keys: &[&str]) -> Result<usize, BridgeError> {
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS import_purge(id TEXT PRIMARY KEY);
         CREATE TEMP TABLE IF NOT EXISTS import_purge_entries(id TEXT PRIMARY KEY);
         CREATE TEMP TABLE IF NOT EXISTS import_purge_search(row INTEGER PRIMARY KEY);
         CREATE TEMP TABLE IF NOT EXISTS import_purge_natives(key TEXT PRIMARY KEY);
         DELETE FROM temp.import_purge; DELETE FROM temp.import_purge_entries;
         DELETE FROM temp.import_purge_search; DELETE FROM temp.import_purge_natives;",
    )?;
    {
        let mut insert = db.prepare("INSERT OR IGNORE INTO temp.import_purge(id) VALUES(?1)")?;
        for id in ids {
            insert.execute(params![id])?;
        }
        let mut insert = db.prepare("INSERT OR IGNORE INTO temp.import_purge_search(row) VALUES(?1)")?;
        for row in search_rows {
            insert.execute(params![row])?;
        }
        let mut insert = db.prepare("INSERT OR IGNORE INTO temp.import_purge_natives(key) VALUES(?1)")?;
        for key in native_keys {
            insert.execute(params![key])?;
        }
    }
    db.execute_batch(
        "INSERT OR IGNORE INTO temp.import_purge_entries(id)
             SELECT id FROM session_entries WHERE session_id IN (SELECT id FROM temp.import_purge);",
    )?;
    let fast = !referenced_elsewhere(db)?;
    if fast {
        db.execute_batch("PRAGMA foreign_keys = OFF;")?;
    }
    let removed = remove_batch(db, fast);
    if fast {
        db.execute_batch("PRAGMA foreign_keys = ON;")?;
    }
    db.execute_batch(
        "DELETE FROM temp.import_purge; DELETE FROM temp.import_purge_entries;
         DELETE FROM temp.import_purge_search; DELETE FROM temp.import_purge_natives;",
    )?;
    removed
}

fn referenced_elsewhere(db: &Connection) -> Result<bool, BridgeError> {
    for (parent, keys) in [("sessions", "temp.import_purge"), ("session_entries", "temp.import_purge_entries")] {
        for (table, column) in references_to(db, parent)? {
            if table == "session_entries" || table == "session_heads" || table == "sessions" {
                continue;
            }
            let found: bool = db.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM \"{table}\" WHERE \"{column}\" IN (SELECT id FROM {keys}))"),
                [],
                |row| row.get(0),
            )?;
            if found {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn remove_batch(db: &Connection, fast: bool) -> Result<usize, BridgeError> {
    let transaction = db.unchecked_transaction()?;
    let lifted: Vec<String> = {
        let mut statement = transaction.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='session_entries'")?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)))?;
        rows.collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|(name, _)| LIFTED_TRIGGERS.contains(&name.as_str()))
            .filter_map(|(name, sql)| sql.map(|sql| {
                (name, sql)
            }))
            .map(|(name, sql)| {
                transaction.execute_batch(&format!("DROP TRIGGER \"{name}\";")).map(|()| sql)
            })
            .collect::<Result<_, _>>()?
    };
    if !fast {
        transaction.execute_batch("PRAGMA defer_foreign_keys = ON;")?;
        for (parent, keys) in [("session_entries", "temp.import_purge_entries"), ("sessions", "temp.import_purge")] {
            for (table, column) in dependents_of(&transaction, parent)? {
                transaction.execute(&format!("DELETE FROM \"{table}\" WHERE \"{column}\" IN (SELECT id FROM {keys})"), [])?;
            }
        }
    }
    let has_search: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='session_entry_fts')", [], |row| row.get(0))?;
    if has_search {
        transaction.execute("DELETE FROM session_entry_fts WHERE rowid IN (SELECT row FROM temp.import_purge_search)", [])?;
    }
    transaction.execute_batch(
        "DELETE FROM session_heads WHERE session_id IN (SELECT id FROM temp.import_purge);
         DELETE FROM session_entries WHERE id IN (SELECT id FROM temp.import_purge_entries);
         DELETE FROM import_native_sessions WHERE native_key IN (SELECT key FROM temp.import_purge_natives);",
    )?;
    let removed = transaction.query_row(
        "SELECT COUNT(*) FROM sessions WHERE kind='imported' AND parent_session_id IS NULL AND id IN (SELECT id FROM temp.import_purge)",
        [],
        |row| row.get::<_, i64>(0),
    )? as usize;
    transaction.execute("DELETE FROM sessions WHERE kind='imported' AND id IN (SELECT id FROM temp.import_purge)", [])?;
    for sql in lifted {
        transaction.execute_batch(&sql)?;
    }
    crate::external_import::install_import_foundation(&transaction)?;
    transaction.commit()?;
    Ok(removed)
}

pub(crate) fn references_to(db: &Connection, parent: &str) -> Result<Vec<(String, String)>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT m.name, f.\"from\" FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
         WHERE m.type='table' AND f.\"table\"=?1 ORDER BY m.name",
    )?;
    let rows = statement.query_map(params![parent], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn dependents_of(db: &Connection, parent: &str) -> Result<Vec<(String, String)>, BridgeError> {
    let mut statement = db.prepare(
        "SELECT m.name, f.\"from\" FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f
         WHERE m.type='table' AND m.name <> ?1 AND f.\"table\"=?1
           AND upper(f.on_delete) NOT IN ('CASCADE','SET NULL','SET DEFAULT')
         ORDER BY m.name",
    )?;
    let rows = statement.query_map(params![parent], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn background_sessions(db: &crate::runtime::DbLock, rules: &Rules, longest: &mut std::time::Duration) -> Result<Vec<String>, BridgeError> {
    let folders: Vec<(String, String)> = held(db, longest, |db| -> Result<Vec<(String, String)>, BridgeError> {
        let mut statement = db.prepare("SELECT id, cwd FROM sessions WHERE kind='imported' AND parent_session_id IS NULL AND cwd IS NOT NULL")?;
        let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    })?;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut checked: HashMap<String, bool> = HashMap::new();
    for (id, cwd) in folders {
        let bridge = *checked.entry(cwd.clone()).or_insert_with(|| rules.is_bridge_folder(&cwd));
        if bridge && seen.insert(id.clone()) {
            out.push(id);
        }
    }
    let probes = held(db, longest, |db| -> Result<Vec<String>, BridgeError> {
        let mut statement = db.prepare(
            "SELECT s.id FROM sessions s
             WHERE s.kind='imported' AND s.parent_session_id IS NULL
               AND EXISTS (SELECT 1 FROM session_entries e WHERE e.session_id=s.id)
               AND NOT EXISTS (SELECT 1 FROM session_entries e WHERE e.session_id=s.id AND e.kind <> 'user.message')",
        )?;
        let only_user: Vec<String> = statement.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
        let mut texts = db.prepare("SELECT json_extract(payload,'$.text') FROM session_entries WHERE session_id=?1")?;
        let mut found = Vec::new();
        for id in only_user {
            let all: Vec<Option<String>> = texts.query_map(params![id], |row| row.get(0))?.collect::<Result<_, _>>()?;
            if command_run(all.iter().map(|text| (Some("user.message"), text.as_deref()))) {
                found.push(id);
            }
        }
        Ok(found)
    })?;
    for id in probes {
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
    Ok(out)
}

#[cfg(test)]
#[path = "import_placement/tests.rs"]
mod tests;
