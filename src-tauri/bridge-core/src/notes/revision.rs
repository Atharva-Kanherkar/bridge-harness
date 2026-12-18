use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::ops::Range;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::doc;
use crate::BridgeError;

const BLOCK_TEXT_CHARS: usize = 2_000;
const MAX_BLOCKS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangedBlock {
    pub heading: Option<String>,
    pub current_text: String,
    pub last_actor: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FieldConflict {
    pub current: Value,
    pub last_actor: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RevisionConflict {
    Required { current_rev: String },
    Stale { current_rev: String, changed_blocks: Vec<ChangedBlock>, conflicting_fields: BTreeMap<String, FieldConflict>, drawing: Option<usize> },
}

impl RevisionConflict {
    fn stale(current_rev: String) -> Self {
        Self::Stale { current_rev, changed_blocks: Vec::new(), conflicting_fields: BTreeMap::new(), drawing: None }
    }

    pub fn current_rev(&self) -> &str {
        match self {
            Self::Required { current_rev } | Self::Stale { current_rev, .. } => current_rev,
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            Self::Required { current_rev } => json!({
                "error": "rev_required",
                "currentRev": current_rev,
                "message": self.to_string(),
            }),
            Self::Stale { current_rev, changed_blocks, conflicting_fields, drawing } => {
                let mut answer = json!({"error": "stale", "currentRev": current_rev, "message": self.to_string()});
                if !changed_blocks.is_empty() {
                    answer["changedBlocks"] = changed_blocks
                        .iter()
                        .map(|block| json!({"heading": block.heading, "currentText": block.current_text, "lastActor": block.last_actor}))
                        .collect();
                }
                if !conflicting_fields.is_empty() {
                    answer["conflictingFields"] = conflicting_fields
                        .iter()
                        .map(|(field, conflict)| (field.clone(), json!({"current": conflict.current, "lastActor": conflict.last_actor})))
                        .collect::<serde_json::Map<_, _>>()
                        .into();
                }
                if let Some(drawing) = drawing {
                    answer["drawing"] = json!(drawing);
                }
                answer
            }
        }
    }
}

impl fmt::Display for RevisionConflict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Required { current_rev } => write!(
                f,
                "This page is shared, so a change needs the revision you read. Read it with notes_read and pass its rev as ifRev (it is {current_rev} now)."
            ),
            Self::Stale { current_rev, .. } => write!(
                f,
                "Someone changed this shared page where your change lands since you read it, so nothing was written. Read it again (it is at {current_rev} now), keep their wording, and retry with the new rev as ifRev."
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rev<'a> {
    seq: i64,
    id: &'a str,
}

fn parse(rev: &str) -> Option<Rev<'_>> {
    let (seq, id) = rev.trim().split_once(':')?;
    let seq = seq.parse::<i64>().ok().filter(|seq| *seq > 0)?;
    (id.len() == 8 && id.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(Rev { seq, id })
}

pub fn format(seq: i64, update_id: &str) -> String {
    format!("{seq}:{}", update_id.get(..8).unwrap_or("00000000"))
}

fn update_id_at(db: &Connection, page_id: &str, seq: i64) -> Result<Option<String>, BridgeError> {
    Ok(db.query_row("SELECT update_id FROM page_updates WHERE page_id=?1 AND seq=?2", params![page_id, seq], |row| row.get(0)).optional()?)
}

pub fn current(db: &Connection, page_id: &str) -> Result<String, BridgeError> {
    let newest: Option<(i64, String)> = db
        .query_row("SELECT seq, update_id FROM page_updates WHERE page_id=?1 ORDER BY seq DESC LIMIT 1", params![page_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    Ok(newest.map_or_else(|| format(0, ""), |(seq, id)| format(seq, &id)))
}

pub fn is_shared(db: &Connection, page_id: &str) -> Result<bool, BridgeError> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pages p JOIN spaces s ON s.id=p.space_id WHERE p.id=?1 AND s.kind IN ('team','org','shared'))
             OR EXISTS(SELECT 1 FROM page_sync WHERE page_id=?1 AND artifact_id IS NOT NULL)",
        params![page_id],
        |row| row.get(0),
    )?)
}

pub fn is_agent(actor: &str) -> bool {
    actor.starts_with("agent:")
}

fn last_actor(db: &Connection, page_id: &str, base_seq: i64, asking: &str) -> Result<String, BridgeError> {
    let mut statement = db.prepare("SELECT actor FROM page_updates WHERE page_id=?1 AND seq>?2 AND scope='shared' ORDER BY seq DESC LIMIT 200")?;
    let actors: Vec<String> = statement.query_map(params![page_id, base_seq], |row| row.get::<_, String>(0))?.collect::<Result<_, _>>()?;
    let asking = public_actor(asking);
    let chosen = actors.iter().map(|actor| public_actor(actor)).find(|actor| *actor != asking).or_else(|| actors.first().map(|actor| public_actor(actor)));
    Ok(chosen.unwrap_or_else(|| "someone".to_owned()))
}

fn public_actor(actor: &str) -> String {
    match actor.strip_prefix("agent:").and_then(|rest| rest.split(':').next()) {
        Some(harness) => format!("agent:{harness}"),
        None => actor.to_owned(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Open,
    Since(i64),
}

pub fn gate(db: &Connection, page_id: &str, actor: &str, if_rev: Option<&str>, current_seq: i64) -> Result<Gate, BridgeError> {
    let refuse = |conflict: RevisionConflict| Err(BridgeError::NoteRevision(Box::new(conflict)));
    let Some(if_rev) = if_rev else {
        if is_agent(actor) && is_shared(db, page_id)? {
            return refuse(RevisionConflict::Required { current_rev: current(db, page_id)? });
        }
        return Ok(Gate::Open);
    };
    let Some(rev) = parse(if_rev) else {
        return refuse(RevisionConflict::stale(current(db, page_id)?));
    };
    let known = rev.seq <= current_seq && update_id_at(db, page_id, rev.seq)?.is_some_and(|id| id.get(..8).is_some_and(|prefix| prefix.eq_ignore_ascii_case(rev.id)));
    if !known {
        return refuse(RevisionConflict::stale(current(db, page_id)?));
    }
    Ok(if rev.seq == current_seq { Gate::Open } else { Gate::Since(rev.seq) })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Block {
    range: Range<usize>,
    heading: Option<String>,
}

fn heading_of(line: &str) -> Option<String> {
    let trimmed = line.trim_start();
    let hashes = trimmed.bytes().take_while(|byte| *byte == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed[hashes..];
    (rest.is_empty() || rest.starts_with(' ')).then(|| rest.trim().to_owned())
}

fn fence_marker(line: &str) -> Option<(u8, usize)> {
    let trimmed = line.trim_start();
    if line.len() - trimmed.len() > 3 {
        return None;
    }
    let first = *trimmed.as_bytes().first()?;
    if first != b'`' && first != b'~' {
        return None;
    }
    let run = trimmed.bytes().take_while(|byte| *byte == first).count();
    (run >= 3).then_some((first, run))
}

fn blocks(text: &str) -> Vec<Block> {
    let mut out = Vec::new();
    let mut heading: Option<String> = None;
    let mut start: Option<(usize, Option<String>)> = None;
    let mut fence: Option<(u8, usize)> = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let content = line.trim_end_matches(['\n', '\r']);
        let line_start = offset;
        offset += line.len();
        if let Some((marker, run)) = fence {
            if fence_marker(content).is_some_and(|(found, length)| found == marker && length >= run && content.trim().bytes().all(|byte| byte == marker)) {
                fence = None;
            }
            continue;
        }
        if content.trim().is_empty() {
            if let Some((block_start, block_heading)) = start.take() {
                out.push(Block { range: block_start..line_start, heading: block_heading });
            }
            continue;
        }
        if let Some(found) = heading_of(content) {
            if let Some((block_start, block_heading)) = start.take() {
                out.push(Block { range: block_start..line_start, heading: block_heading });
            }
            heading = Some(found);
        }
        if start.is_none() {
            start = Some((line_start, heading.clone()));
        }
        if let Some(marker) = fence_marker(content) {
            fence = Some(marker);
        }
    }
    if let Some((block_start, block_heading)) = start {
        out.push(Block { range: block_start..text.len(), heading: block_heading });
    }
    out
}

fn block_text(text: &str, block: &Block) -> String {
    let body = text[block.range.clone()].trim_end();
    let mut clipped: String = body.chars().take(BLOCK_TEXT_CHARS).collect();
    if clipped.len() < body.len() {
        clipped.push_str("\n[cut]");
    }
    clipped
}

fn changed_blocks(base: &str, current: &str) -> Vec<bool> {
    let mut unchanged: HashMap<(Option<&str>, &str), usize> = HashMap::new();
    let base_blocks = blocks(base);
    for block in &base_blocks {
        *unchanged.entry((block.heading.as_deref(), base[block.range.clone()].trim_end())).or_default() += 1;
    }
    blocks(current)
        .iter()
        .map(|block| {
            let text = current[block.range.clone()].trim_end();
            match unchanged.get_mut(&(block.heading.as_deref(), text)) {
                Some(count) if *count > 0 => {
                    *count -= 1;
                    false
                }
                _ => true,
            }
        })
        .collect()
}

pub fn check_edits(db: &Connection, page_id: &str, actor: &str, base_seq: i64, current: &str, old_strs: &[&str]) -> Result<(), BridgeError> {
    let (base_doc, _) = doc::load_page(db, page_id, Some(base_seq))?;
    let base = base_doc.body();
    let base_blocks = blocks(&base);
    let current_blocks = blocks(current);
    let changed = changed_blocks(&base, current);
    let mut hits: Vec<usize> = Vec::new();
    let mut gone: Vec<Block> = Vec::new();
    let mut stale_without_block = false;
    let mark_overlapping = |range: Range<usize>, hits: &mut Vec<usize>| {
        for (index, block) in current_blocks.iter().enumerate() {
            let overlaps = block.range.start < range.end && range.start < block.range.end;
            if overlaps && changed[index] && !hits.contains(&index) {
                hits.push(index);
            }
        }
    };
    for old in old_strs.iter().filter(|old| !old.is_empty()) {
        let found: Vec<usize> = current.match_indices(old).map(|(at, _)| at).collect();
        match found.as_slice() {
            [at] => mark_overlapping(*at..at + old.len(), &mut hits),
            [] => {
                if let Some(at) = base.find(old) {
                    let range = at..at + old.len();
                    let mut matched = false;
                    for block in &base_blocks {
                        if block.range.start < range.end && range.start < block.range.end {
                            if !gone.contains(block) {
                                gone.push(block.clone());
                            }
                            matched = true;
                        }
                    }
                    if !matched {
                        stale_without_block = true;
                    }
                }
            }
            many => {
                for at in many {
                    mark_overlapping(*at..at + old.len(), &mut hits);
                }
                if base.match_indices(old).take(2).count() == 1 {
                    stale_without_block = true;
                }
            }
        }
    }
    if hits.is_empty() && gone.is_empty() && !stale_without_block {
        return Ok(());
    }
    let actor = last_actor(db, page_id, base_seq, actor)?;
    let mut reported: Vec<ChangedBlock> = hits
        .iter()
        .map(|index| ChangedBlock { heading: current_blocks[*index].heading.clone(), current_text: block_text(current, &current_blocks[*index]), last_actor: actor.clone() })
        .collect();
    for block in gone {
        let now = current_blocks.iter().zip(&changed).find(|(candidate, changed)| **changed && candidate.heading == block.heading).map(|(candidate, _)| block_text(current, candidate));
        reported.push(ChangedBlock { heading: block.heading, current_text: now.unwrap_or_default(), last_actor: actor.clone() });
    }
    reported.truncate(MAX_BLOCKS);
    Err(BridgeError::NoteRevision(Box::new(RevisionConflict::Stale {
        current_rev: current_rev_or_unknown(db, page_id),
        changed_blocks: reported,
        conflicting_fields: BTreeMap::new(),
        drawing: None,
    })))
}

fn current_rev_or_unknown(db: &Connection, page_id: &str) -> String {
    current(db, page_id).unwrap_or_else(|_| format(0, ""))
}

pub fn field_values(live: &doc::PageDoc, fields: &[String]) -> BTreeMap<String, Value> {
    let props = live.props();
    let values = live.values();
    fields
        .iter()
        .map(|field| {
            let value = match field.as_str() {
                "title" => json!(props.title),
                "kind" => json!(props.kind),
                "tags" => json!(props.tags),
                "state" => json!(props.state),
                "parentId" => json!(props.parent_id),
                property => values.get(property.strip_prefix("property:").unwrap_or(property)).cloned().unwrap_or(Value::Null),
            };
            (field.clone(), value)
        })
        .collect()
}

pub fn check_fields(db: &Connection, page_id: &str, actor: &str, base_seq: i64, current: &doc::PageDoc, fields: &[String]) -> Result<(), BridgeError> {
    if fields.is_empty() {
        return Ok(());
    }
    let (base, _) = doc::load_page(db, page_id, Some(base_seq))?;
    let before = field_values(&base, fields);
    let now = field_values(current, fields);
    let changed: Vec<(&String, &Value)> = now.iter().filter(|(field, value)| before.get(*field) != Some(*value)).collect();
    if changed.is_empty() {
        return Ok(());
    }
    let actor = last_actor(db, page_id, base_seq, actor)?;
    let conflicting_fields = changed.into_iter().map(|(field, value)| (field.clone(), FieldConflict { current: value.clone(), last_actor: actor.clone() })).collect();
    Err(BridgeError::NoteRevision(Box::new(RevisionConflict::Stale {
        current_rev: current_rev_or_unknown(db, page_id),
        changed_blocks: Vec::new(),
        conflicting_fields,
        drawing: None,
    })))
}

pub fn check_drawing(db: &Connection, page_id: &str, base_seq: i64, current: &str, number: usize) -> Result<(), BridgeError> {
    let (base, _) = doc::load_page(db, page_id, Some(base_seq))?;
    let base = base.body();
    let fence_text = |text: &str| super::drawing::find(text).get(number.wrapping_sub(1)).map(|fence| text[fence.body_start..fence.body_end].to_owned());
    if fence_text(&base) == fence_text(current) {
        return Ok(());
    }
    Err(BridgeError::NoteRevision(Box::new(RevisionConflict::Stale {
        current_rev: current_rev_or_unknown(db, page_id),
        changed_blocks: Vec::new(),
        conflicting_fields: BTreeMap::new(),
        drawing: Some(number),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(text: &str) -> Vec<(String, Option<String>)> {
        blocks(text).iter().map(|block| (text[block.range.clone()].trim_end().to_owned(), block.heading.clone())).collect()
    }

    #[test]
    fn a_rev_names_a_seq_and_eight_hex() {
        assert_eq!(format(42, "a1b2c3d4e5f6"), "42:a1b2c3d4");
        assert_eq!(parse("42:a1b2c3d4"), Some(Rev { seq: 42, id: "a1b2c3d4" }));
        for bad in ["", "42", "42:", "x:a1b2c3d4", "0:a1b2c3d4", "-1:a1b2c3d4", "42:a1b2c3", "42:a1b2c3d4e", "42:zzzzzzzz"] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn blocks_split_on_blank_lines_and_headings_and_keep_fences_whole() {
        let text = "# Plan\nfirst para\nstill first\n\nsecond para\n## Risks\n- one\n- two\n\n```rust\nlet a = 1;\n\nlet b = 2;\n```\n\ntail";
        assert_eq!(
            texts(text),
            vec![
                ("# Plan\nfirst para\nstill first".to_owned(), Some("Plan".to_owned())),
                ("second para".to_owned(), Some("Plan".to_owned())),
                ("## Risks\n- one\n- two".to_owned(), Some("Risks".to_owned())),
                ("```rust\nlet a = 1;\n\nlet b = 2;\n```".to_owned(), Some("Risks".to_owned())),
                ("tail".to_owned(), Some("Risks".to_owned())),
            ]
        );
        assert!(texts("").is_empty());
        assert_eq!(texts("#hashtag line")[0].1, None, "#tag is not a heading");
    }

    #[test]
    fn only_blocks_that_differ_from_base_count_as_changed() {
        let base = "a\n\nb\n\nb\n\nc";
        let current = "a\n\nb\n\nB!\n\nc\n\nnew";
        assert_eq!(changed_blocks(base, current), vec![false, false, true, false, true]);
    }

    #[test]
    fn answers_keep_their_shape() {
        let required = RevisionConflict::Required { current_rev: "3:abcdef01".into() };
        assert_eq!(required.to_json()["error"], "rev_required");
        assert_eq!(required.to_json()["currentRev"], "3:abcdef01");
        let stale = RevisionConflict::Stale {
            current_rev: "4:abcdef02".into(),
            changed_blocks: vec![ChangedBlock { heading: Some("Plan".into()), current_text: "x".into(), last_actor: "person".into() }],
            conflicting_fields: BTreeMap::from([("title".to_owned(), FieldConflict { current: json!("New"), last_actor: "agent:codex".into() })]),
            drawing: Some(2),
        };
        let answer = stale.to_json();
        assert_eq!(answer["error"], "stale");
        assert_eq!(answer["changedBlocks"][0], json!({"heading": "Plan", "currentText": "x", "lastActor": "person"}));
        assert_eq!(answer["conflictingFields"]["title"], json!({"current": "New", "lastActor": "agent:codex"}));
        assert_eq!(answer["drawing"], 2);
        assert_eq!(public_actor("agent:claude:local-session"), "agent:claude");
        assert_eq!(public_actor("person"), "person");
    }

    use crate::notes::service::tests::service;
    use crate::notes::service::{CreatePage, EditPage, NotesService, UpdateNote};
    use bridge_protocol::messages::{NoteAppend, NoteTextEdit};

    const AGENT: &str = "agent:claude:local-session-1";
    const OTHER: &str = "agent:codex:local-session-2";

    fn page(notes: &NotesService, body: &str, shared: bool) -> String {
        let id = notes.create(CreatePage { title: Some("Plan".into()), content: Some(body.into()), ..Default::default() }, "person").unwrap().id;
        if shared {
            notes.with_db(|db| Ok(db.execute("INSERT INTO page_sync(page_id, owner_id, artifact_id) VALUES(?1, 'own_x', 'art_1')", params![id])?)).unwrap();
        }
        id
    }

    fn rev(notes: &NotesService, id: &str) -> String {
        notes.revision(id).unwrap().0
    }

    fn rows(notes: &NotesService, id: &str) -> i64 {
        notes.with_db(|db| Ok(db.query_row("SELECT COUNT(*) FROM page_updates WHERE page_id=?1", params![id], |row| row.get(0))?)).unwrap()
    }

    fn replace(id: &str, old: &str, new: &str, if_rev: Option<String>) -> EditPage {
        EditPage { id: id.into(), edits: vec![NoteTextEdit { old_str: old.into(), new_str: new.into() }], if_rev, ..Default::default() }
    }

    fn conflict(error: BridgeError) -> RevisionConflict {
        match error {
            BridgeError::NoteRevision(conflict) => *conflict,
            other => panic!("expected a revision conflict, got {other}"),
        }
    }

    const BODY: &str = "## Goals\nShip the beta in March.\n\n## Risks\nThe CI is slow.\n\n## Owners\nAlice and Bob.\n";

    #[test]
    fn read_gives_a_rev_of_the_newest_row_and_says_whether_the_page_is_shared() {
        let (_dir, notes) = service();
        let private = page(&notes, BODY, false);
        let shared = page(&notes, BODY, true);
        let (current, is_shared) = notes.revision(&private).unwrap();
        assert!(!is_shared);
        assert!(notes.revision(&shared).unwrap().1);
        let (seq, id) = current.split_once(':').unwrap();
        assert_eq!(seq.parse::<i64>().unwrap(), notes.read(&private).unwrap().note.seq);
        assert_eq!(id.len(), 8);
        notes.edit(replace(&private, "March", "April", None), "person").unwrap();
        assert_ne!(rev(&notes, &private), current, "every write moves the rev");
    }

    #[test]
    fn a_team_org_or_shared_space_makes_a_page_shared() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, false);
        for kind in ["team", "org", "shared"] {
            notes
                .with_db(|db| {
                    db.execute("INSERT OR REPLACE INTO spaces(id, name, kind, created_at) VALUES('s1', 'S', ?1, 'now')", params![kind])?;
                    Ok(db.execute("UPDATE pages SET space_id='s1' WHERE id=?1", params![id])?)
                })
                .unwrap();
            assert!(notes.revision(&id).unwrap().1, "{kind}");
        }
    }

    #[test]
    fn an_agent_on_a_shared_page_must_name_a_rev_and_writes_nothing_without_one() {
        let (_dir, notes) = service();
        let shared = page(&notes, BODY, true);
        let private = page(&notes, BODY, false);
        let before = rows(&notes, &shared);
        let refused = conflict(notes.edit(replace(&shared, "March", "April", None), AGENT).unwrap_err());
        assert_eq!(refused, RevisionConflict::Required { current_rev: rev(&notes, &shared) });
        assert_eq!(rows(&notes, &shared), before, "nothing was written");
        let refused = conflict(notes.update(UpdateNote { id: shared.clone(), title: Some("New".into()), ..Default::default() }, AGENT).unwrap_err());
        assert!(matches!(refused, RevisionConflict::Required { .. }));
        notes.edit(replace(&shared, "March", "April", None), "person").unwrap();
        notes.edit(replace(&private, "March", "April", None), AGENT).unwrap();
        notes.edit(EditPage { id: shared.clone(), append: Some(NoteAppend { content: "- note".into(), position: "end".into() }), ..Default::default() }, AGENT).unwrap();
        notes.update(UpdateNote { id: shared.clone(), add_session_id: Some("s9".into()), ..Default::default() }, AGENT).unwrap();
    }

    #[test]
    fn the_current_rev_applies() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        notes.edit(replace(&id, "March", "April", Some(rev(&notes, &id))), AGENT).unwrap();
        assert!(notes.read(&id).unwrap().markdown.contains("Ship the beta in April."));
        notes.update(UpdateNote { id: id.clone(), title: Some("Plan v2".into()), if_rev: Some(rev(&notes, &id)), ..Default::default() }, AGENT).unwrap();
    }

    #[test]
    fn an_old_rev_merges_an_edit_to_a_block_nobody_changed() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        let read = rev(&notes, &id);
        notes.edit(replace(&id, "The CI is slow.", "The CI is slow and flaky.", Some(read.clone())), OTHER).unwrap();
        notes.edit(replace(&id, "Ship the beta in March.", "Ship the beta in April.", Some(read)), AGENT).unwrap();
        let text = notes.read(&id).unwrap().markdown;
        assert!(text.contains("Ship the beta in April.") && text.contains("The CI is slow and flaky."), "{text}");
    }

    #[test]
    fn an_old_rev_on_a_changed_block_is_stale_with_its_current_text() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        let read = rev(&notes, &id);
        notes.edit(replace(&id, "The CI is slow.", "The CI is slow; Dana owns it.", None), "person").unwrap();
        let before = rows(&notes, &id);
        let error = notes.edit(replace(&id, "## Risks\nThe CI", "## Risks\nOur CI", Some(read)), AGENT).unwrap_err();
        let RevisionConflict::Stale { current_rev, changed_blocks, .. } = conflict(error) else { panic!("stale") };
        assert_eq!(current_rev, rev(&notes, &id));
        assert_eq!(changed_blocks.len(), 1);
        assert_eq!(changed_blocks[0].heading.as_deref(), Some("Risks"));
        assert_eq!(changed_blocks[0].current_text, "## Risks\nThe CI is slow; Dana owns it.");
        assert_eq!(changed_blocks[0].last_actor, "person");
        assert_eq!(rows(&notes, &id), before, "nothing was written");
        notes.edit(replace(&id, "The CI is slow; Dana owns it.", "Our CI is slow; Dana owns it.", Some(current_rev)), AGENT).unwrap();
        assert!(notes.read(&id).unwrap().markdown.contains("Our CI is slow; Dana owns it."));
    }

    #[test]
    fn quoting_text_someone_removed_is_stale_not_a_plain_miss() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        let read = rev(&notes, &id);
        notes.edit(replace(&id, "Alice and Bob.", "Carol.", None), "person").unwrap();
        let RevisionConflict::Stale { changed_blocks, .. } = conflict(notes.edit(replace(&id, "Alice and Bob.", "Alice, Bob and Eve.", Some(read)), AGENT).unwrap_err()) else {
            panic!("stale")
        };
        assert_eq!(changed_blocks[0].heading.as_deref(), Some("Owners"));
        assert_eq!(changed_blocks[0].current_text, "## Owners\nCarol.");
    }

    #[test]
    fn a_stale_report_names_the_agent_without_its_local_chat() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        let read = rev(&notes, &id);
        notes.edit(replace(&id, "The CI is slow.", "The CI is fast now.", Some(read.clone())), OTHER).unwrap();
        let RevisionConflict::Stale { changed_blocks, .. } = conflict(notes.edit(replace(&id, "The CI is slow.", "x", Some(read)), AGENT).unwrap_err()) else { panic!("stale") };
        assert_eq!(changed_blocks[0].last_actor, "agent:codex");
        assert!(!format!("{changed_blocks:?}").contains("local-session"));
    }

    #[test]
    fn a_rev_that_names_no_row_of_this_page_is_stale() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        let other = page(&notes, "other page", true);
        let current = rev(&notes, &id);
        let (seq, _) = current.split_once(':').unwrap();
        let future = format!("{}:{}", seq.parse::<i64>().unwrap() + 5, &current[current.len() - 8..]);
        for bad in [rev(&notes, &other), format!("{seq}:00000000"), future, "garbage".into()] {
            let refused = conflict(notes.edit(replace(&id, "March", "April", Some(bad.clone())), AGENT).unwrap_err());
            assert!(matches!(&refused, RevisionConflict::Stale { current_rev, .. } if *current_rev == current), "{bad}: {refused:?}");
        }
    }

    #[test]
    fn set_refuses_only_a_field_someone_changed() {
        let (_dir, notes) = service();
        let id = page(&notes, BODY, true);
        let read = rev(&notes, &id);
        notes.update(UpdateNote { id: id.clone(), title: Some("Plan (Dana)".into()), ..Default::default() }, "person").unwrap();
        notes.update(UpdateNote { id: id.clone(), tags: Some(vec!["beta".into()]), if_rev: Some(read.clone()), ..Default::default() }, AGENT).unwrap();
        let before = rows(&notes, &id);
        let RevisionConflict::Stale { conflicting_fields, .. } =
            conflict(notes.update(UpdateNote { id: id.clone(), title: Some("Plan (agent)".into()), state: Some("doing".into()), if_rev: Some(read), ..Default::default() }, AGENT).unwrap_err())
        else {
            panic!("stale")
        };
        assert_eq!(conflicting_fields.keys().collect::<Vec<_>>(), vec!["title"]);
        assert_eq!(conflicting_fields["title"].current, json!("Plan (Dana)"));
        assert_eq!(conflicting_fields["title"].last_actor, "person", "the agent's own later tag write is not who it collided with");
        assert_eq!(rows(&notes, &id), before);
        assert_eq!(notes.read(&id).unwrap().note.title.as_deref(), Some("Plan (Dana)"));
    }

    fn drawing_page(notes: &NotesService) -> String {
        let scene = crate::notes::drawing::serialize(&crate::notes::drawing::empty_scene());
        page(notes, &format!("Intro\n\n```excalidraw\n{scene}\n```\n"), true)
    }

    fn redraw(notes: &NotesService, id: &str, from: &str, to: &str, drawing: Option<usize>, if_rev: Option<String>, actor: &str) -> Result<(), BridgeError> {
        let text = notes.read(id).unwrap().markdown.replacen(from, to, 1);
        let base_seq = Some(notes.read(id).unwrap().note.seq);
        notes.edit(EditPage { id: id.into(), text: Some(text), base_seq, if_rev, drawing, ..Default::default() }, actor).map(|_| ())
    }

    #[test]
    fn a_drawing_someone_changed_is_stale_and_a_new_drawing_merges() {
        let (_dir, notes) = service();
        let id = drawing_page(&notes);
        let read = rev(&notes, &id);
        redraw(&notes, &id, "Intro", "Intro, edited", None, None, "person").unwrap();
        redraw(&notes, &id, "\"elements\":[]", "\"elements\":[ ]", Some(1), Some(read.clone()), AGENT).unwrap();
        let read = rev(&notes, &id);
        redraw(&notes, &id, "\"elements\":[ ]", "\"elements\":[  ]", Some(1), None, "person").unwrap();
        let RevisionConflict::Stale { drawing, .. } = conflict(redraw(&notes, &id, "Intro", "Intro!", Some(1), Some(read.clone()), AGENT).unwrap_err()) else { panic!("stale") };
        assert_eq!(drawing, Some(1));
        redraw(&notes, &id, "Intro", "Intro!", None, Some(read), AGENT).unwrap();
        let before = rows(&notes, &id);
        let refused = conflict(redraw(&notes, &id, "\"elements\":[  ]", "\"elements\":[   ]", Some(1), None, AGENT).unwrap_err());
        assert_eq!(refused, RevisionConflict::Required { current_rev: rev(&notes, &id) });
        assert_eq!(rows(&notes, &id), before, "nothing was written");
    }

    #[test]
    fn sequential_edits_cannot_bypass_stale_on_a_changed_block() {
        let (_dir, notes) = service();
        let id = page(&notes, "## One\nalpha foo\n\n## Two\nbeta foo\n", true);
        let read = rev(&notes, &id);
        notes.edit(replace(&id, "beta foo", "beta foo (Dana)", None), "person").unwrap();
        let before = rows(&notes, &id);
        let error = notes
            .edit(
                EditPage {
                    id: id.clone(),
                    edits: vec![
                        NoteTextEdit { old_str: "alpha foo".into(), new_str: "alpha X".into() },
                        NoteTextEdit { old_str: "foo".into(), new_str: "Y".into() },
                    ],
                    if_rev: Some(read),
                    ..Default::default()
                },
                AGENT,
            )
            .unwrap_err();
        let RevisionConflict::Stale { changed_blocks, .. } = conflict(error) else { panic!("stale") };
        assert_eq!(changed_blocks.len(), 1);
        assert_eq!(changed_blocks[0].heading.as_deref(), Some("Two"));
        assert_eq!(rows(&notes, &id), before, "nothing was written");
        assert!(notes.read(&id).unwrap().markdown.contains("beta foo (Dana)"));
    }

    #[test]
    fn multi_match_drift_and_leading_newline_deletions_report_stale() {
        let (_dir, notes) = service();
        let id = page(&notes, "## A\nShip it.\n\n## B\nLater.\n", true);
        let read = rev(&notes, &id);
        notes.edit(replace(&id, "Later.", "Ship it.", None), "person").unwrap();
        let error = notes.edit(replace(&id, "Ship it.", "Done.", Some(read)), AGENT).unwrap_err();
        assert!(matches!(conflict(error), RevisionConflict::Stale { .. }));

        let read2 = rev(&notes, &id);
        notes.edit(replace(&id, "## B\nShip it.", "## B\nMoved.", None), "person").unwrap();
        let error = notes.edit(replace(&id, "\n## B\nShip it.", "\n## B\nKept.", Some(read2)), AGENT).unwrap_err();
        assert!(matches!(conflict(error), RevisionConflict::Stale { .. }));
    }

    #[test]
    fn changed_blocks_scoping_respects_headings() {
        let base = "## One\n\nTODO\n\n## Two\n\nDone\n";
        let current = "## One\n\nDone\n\n## Two\n\nTODO\n";
        assert_eq!(changed_blocks(base, current), vec![false, true, false, true]);
    }
}
