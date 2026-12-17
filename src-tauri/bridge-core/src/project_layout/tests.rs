use super::*;
use proptest::prelude::*;
use std::path::Path;

/// Two repositories with checkouts, and two plain folders.
fn database() -> Connection {
    let db = crate::store::open(Path::new(":memory:")).unwrap();
    db.execute_batch(
        "INSERT INTO projects(id,name,path,created_at) VALUES('p1','one','/r/one','t'),('p2','two','/r/two','t');
         INSERT INTO workspaces(id,project_id,title,path,status,created_at) VALUES
           ('w1','p1','one','/r/one','idle','t'),
           ('w1b','p1','feature','/r/one-feature','idle','t'),
           ('w2','p2','two','/r/two','idle','t'),
           ('f1',NULL,'scratch','/f/scratch','idle','t'),
           ('f2',NULL,'notes','/f/notes','idle','t');",
    )
    .unwrap();
    db
}

fn group(id: &str) -> ProjectItem {
    item(ProjectItemKind::Group, id)
}
fn project(id: &str) -> ProjectItem {
    item(ProjectItemKind::Project, id)
}
fn workspace(id: &str) -> ProjectItem {
    item(ProjectItemKind::Workspace, id)
}
fn in_group(id: &str) -> ProjectContainer {
    ProjectContainer::Group { id: id.into() }
}

fn new_group(db: &Connection, name: &str, parent: Option<&str>) -> String {
    create_group(db, name, parent, None, None, "now").unwrap().0
}

/// The arranged children of a container, as `kind:id`.
fn order(db: &Connection, holder: Holder) -> Vec<String> {
    children(db, &holder)
        .unwrap()
        .into_iter()
        .map(|child| {
            let kind = match child.kind {
                ProjectItemKind::Group => "g",
                ProjectItemKind::Project => "p",
                ProjectItemKind::Workspace => "w",
            };
            format!("{kind}:{}", child.id)
        })
        .collect()
}

fn names(db: &Connection) -> HashMap<String, String> {
    layout(db).unwrap().groups.into_iter().map(|group| (group.id, group.name)).collect()
}

fn refused(result: Result<impl std::fmt::Debug, BridgeError>, words: &str) {
    match result {
        Err(BridgeError::Invalid(message)) => assert!(message.contains(words), "{message:?} should say {words:?}"),
        other => panic!("expected a refusal saying {words:?}, got {other:?}"),
    }
}

#[test]
fn a_fresh_store_has_an_empty_layout() {
    let db = database();
    assert_eq!(layout(&db).unwrap(), ProjectLayout::default());
}

#[test]
fn groups_are_made_last_or_at_an_index_and_nest() {
    let db = database();
    let code = new_group(&db, "  Code ", None);
    let bots = new_group(&db, "Bots", None);
    let (first, _) = create_group(&db, "First", None, Some(0), None, "now").unwrap();
    assert_eq!(order(&db, Holder::Root), vec![format!("g:{first}"), format!("g:{code}"), format!("g:{bots}")]);
    let work = new_group(&db, "Work", Some(&code));
    let groups = layout(&db).unwrap().groups;
    let work_row = groups.iter().find(|group| group.id == work).unwrap();
    assert_eq!(work_row.parent_id.as_deref(), Some(code.as_str()));
    assert_eq!(work_row.position, 0);
    assert_eq!(names(&db)[&code], "Code", "names are trimmed");
    let positions: Vec<u32> = groups.iter().filter(|group| group.parent_id.is_none()).map(|group| group.position).collect();
    assert_eq!(positions, vec![0, 1, 2], "top-level positions are dense");
}

#[test]
fn a_group_needs_a_short_name_a_known_parent_and_a_plain_colour() {
    let db = database();
    refused(create_group(&db, "   ", None, None, None, "now"), "needs a name");
    refused(create_group(&db, &"x".repeat(MAX_PROJECT_GROUP_NAME + 1), None, None, None, "now"), "at most");
    refused(create_group(&db, "Orphan", Some("ghost"), None, None, "now"), "no longer exists");
    refused(create_group(&db, "Loud", None, None, Some("red; drop"), "now"), "colour");
    let (id, layout) = create_group(&db, "Blue", None, None, Some(" blue "), "now").unwrap();
    assert_eq!(layout.groups.iter().find(|group| group.id == id).unwrap().color.as_deref(), Some("blue"));
    assert_eq!(names(&db).len(), 1, "refused groups wrote nothing");
}

#[test]
fn names_and_colours_are_taken_up_to_their_limits() {
    let db = database();
    let longest = "x".repeat(MAX_PROJECT_GROUP_NAME);
    let (id, layout) = create_group(&db, &longest, None, None, None, "now").unwrap();
    assert_eq!(layout.groups[0].name, longest, "a name of exactly the limit is kept");
    for colour in ["#3b82f6", "accent-blue", "Blue2"] {
        let (layout, _) = update_group(&db, &id, None, Some(colour), "later").unwrap();
        assert_eq!(layout.groups[0].color.as_deref(), Some(colour));
    }
    let widest = "a".repeat(32);
    let (layout, _) = update_group(&db, &id, None, Some(&widest), "later").unwrap();
    assert_eq!(layout.groups[0].color.as_deref(), Some(widest.as_str()), "a colour of exactly the limit is kept");
    refused(update_group(&db, &id, None, Some(&"a".repeat(33)), "later"), "colour");
    refused(update_group(&db, &id, None, Some("blue!"), "later"), "colour");
}

#[test]
fn arrange_takes_exactly_the_most_items_it_allows() {
    let db = database();
    let most = vec![project("p1"); MAX_ARRANGED_PROJECT_ITEMS];
    let (_, changed) = arrange(&db, &ProjectContainer::Root, &most, "now").unwrap();
    assert!(changed);
    assert_eq!(order(&db, Holder::Root), vec!["p:p1"]);
}

#[test]
fn a_folder_that_joins_a_project_reports_no_group() {
    let db = database();
    let work = new_group(&db, "Work", None);
    arrange(&db, &in_group(&work), &[workspace("f1")], "now").unwrap();
    assert_eq!(layout_place(&db, &workspace("f1")).group_id.as_deref(), Some(work.as_str()));
    // The folder is now a checkout of p1: it sits under its project, not in the group.
    db.execute("UPDATE workspaces SET project_id='p1' WHERE id='f1'", []).unwrap();
    assert_eq!(layout_place(&db, &workspace("f1")).group_id, None);
}

#[test]
fn a_folder_that_becomes_a_repository_hands_its_place_to_the_project() {
    let db = database();
    let work = new_group(&db, "Work", None);
    arrange(&db, &in_group(&work), &[workspace("f2"), workspace("f1"), project("p1")], "now").unwrap();
    set_collapsed(&db, &workspace("f1"), true).unwrap();
    db.execute_batch(
        "INSERT INTO projects(id,name,path,created_at) VALUES('p3','scratch','/f/scratch','t');
         UPDATE workspaces SET project_id='p3' WHERE id='f1';",
    )
    .unwrap();
    assert!(hand_place_to_project(&db, "f1", "p3").unwrap());
    assert_eq!(order(&db, Holder::Group(work.clone())), vec!["w:f2", "p:p3", "p:p1"], "the same spot, in the same group");
    assert!(layout_place(&db, &project("p3")).collapsed);
    assert!(layout(&db).unwrap().places.iter().all(|place| place.item != workspace("f1")), "the checkout starts unarranged in its project");

    // A folder nobody arranged has nothing to hand over.
    assert!(!hand_place_to_project(&db, "w2", "p2").unwrap());

    // A project with a place of its own keeps it.
    db.execute("UPDATE workspaces SET project_id='p1' WHERE id='f2'", []).unwrap();
    assert!(hand_place_to_project(&db, "f2", "p1").unwrap());
    assert_eq!(order(&db, Holder::Group(work)), vec!["p:p3", "p:p1"]);
}

#[test]
fn update_renames_and_recolours_and_reports_no_change_when_nothing_moved() {
    let db = database();
    let id = new_group(&db, "Work", None);
    let (_, changed) = update_group(&db, &id, Some("Work"), None, "later").unwrap();
    assert!(!changed, "the same name is no change");
    let (layout, changed) = update_group(&db, &id, Some("Office"), Some("green"), "later").unwrap();
    assert!(changed);
    let row = &layout.groups[0];
    assert_eq!((row.name.as_str(), row.color.as_deref()), ("Office", Some("green")));
    let (layout, _) = update_group(&db, &id, None, Some(""), "later").unwrap();
    assert_eq!(layout.groups[0].color, None, "an empty colour clears it");
    refused(update_group(&db, "ghost", Some("x"), None, "later"), "no longer exists");
    refused(update_group(&db, &id, Some(" "), None, "later"), "needs a name");
}

#[test]
fn arrange_puts_named_children_first_and_keeps_the_rest_in_order() {
    let db = database();
    let work = new_group(&db, "Work", None);
    let (_, changed) = arrange(&db, &in_group(&work), &[project("p1"), workspace("f1"), project("p2")], "now").unwrap();
    assert!(changed);
    assert_eq!(order(&db, Holder::Group(work.clone())), vec!["p:p1", "w:f1", "p:p2"]);
    arrange(&db, &in_group(&work), &[project("p2")], "now").unwrap();
    assert_eq!(order(&db, Holder::Group(work.clone())), vec!["p:p2", "p:p1", "w:f1"]);
    let (_, changed) = arrange(&db, &in_group(&work), &[project("p2"), project("p2")], "now").unwrap();
    assert!(!changed, "the same order, named twice, changes nothing");
}

#[test]
fn an_archived_item_stays_beside_its_old_neighbour_through_a_move() {
    let db = database();
    let archive = |id: &str, at: Option<&str>| db.execute("UPDATE workspaces SET archived_at=?2 WHERE id=?1", params![id, at]).unwrap();
    arrange(&db, &ProjectContainer::Root, &[project("p1"), workspace("f1"), workspace("f2"), project("p2")], "now").unwrap();
    // The app cannot see f1, so it names the rest with p2 one place up.
    archive("f1", Some("now"));
    arrange(&db, &ProjectContainer::Root, &[project("p1"), project("p2"), workspace("f2")], "now").unwrap();
    archive("f1", None);
    assert_eq!(order(&db, Holder::Root), vec!["p:p1", "w:f1", "p:p2", "w:f2"]);

    // A project goes off screen with its last live checkout. It led, so it
    // still does, and what followed it still follows it.
    archive("w1", Some("now"));
    archive("w1b", Some("now"));
    archive("f1", Some("now"));
    arrange(&db, &ProjectContainer::Root, &[workspace("f2"), project("p2")], "now").unwrap();
    assert_eq!(order(&db, Holder::Root), vec!["p:p1", "w:f1", "w:f2", "p:p2"]);

    // One live checkout keeps a project on screen: unnamed, it goes last.
    archive("w1b", None);
    arrange(&db, &ProjectContainer::Root, &[project("p2"), workspace("f2")], "now").unwrap();
    assert_eq!(order(&db, Holder::Root), vec!["p:p2", "w:f2", "p:p1", "w:f1"]);
}

#[test]
fn moving_an_item_out_renumbers_where_it_was() {
    let db = database();
    let work = new_group(&db, "Work", None);
    let home = new_group(&db, "Home", None);
    arrange(&db, &in_group(&work), &[project("p1"), project("p2"), workspace("f1")], "now").unwrap();
    arrange(&db, &in_group(&home), &[project("p1")], "now").unwrap();
    assert_eq!(order(&db, Holder::Group(home.clone())), vec!["p:p1"]);
    let left: Vec<(String, Option<u32>)> = layout(&db)
        .unwrap()
        .places
        .iter()
        .filter(|place| place.group_id.as_deref() == Some(work.as_str()))
        .map(|place| (place.item.id.clone(), place.position))
        .collect();
    assert_eq!(left, vec![("p2".into(), Some(0)), ("f1".into(), Some(1))]);
    arrange(&db, &ProjectContainer::Root, &[project("p2")], "now").unwrap();
    assert_eq!(order(&db, Holder::Root), vec!["p:p2".to_owned(), format!("g:{work}"), format!("g:{home}")]);
    assert_eq!(order(&db, Holder::Group(work)), vec!["w:f1"]);
}

#[test]
fn groups_move_with_everything_inside_and_never_into_themselves() {
    let db = database();
    let code = new_group(&db, "Code", None);
    let work = new_group(&db, "Work", Some(&code));
    let deep = new_group(&db, "Deep", Some(&work));
    arrange(&db, &in_group(&deep), &[project("p1")], "now").unwrap();
    refused(arrange(&db, &in_group(&code), &[group(&code)], "now"), "inside itself");
    refused(arrange(&db, &in_group(&deep), &[group(&code)], "now"), "inside itself");
    refused(arrange(&db, &ProjectContainer::Project { id: "p1".into() }, &[group(&work)], "now"), "only its own checkouts");
    let (_, changed) = arrange(&db, &ProjectContainer::Root, &[group(&work)], "now").unwrap();
    assert!(changed);
    assert_eq!(order(&db, Holder::Root), vec![format!("g:{work}"), format!("g:{code}")]);
    assert_eq!(order(&db, Holder::Group(work)), vec![format!("g:{deep}")], "the subtree came along");
    assert_eq!(order(&db, Holder::Group(deep)), vec!["p:p1"]);
    assert!(order(&db, Holder::Group(code)).is_empty());
}

#[test]
fn checkouts_stay_under_their_project_and_folders_stay_out_of_projects() {
    let db = database();
    let work = new_group(&db, "Work", None);
    let p1 = ProjectContainer::Project { id: "p1".into() };
    refused(arrange(&db, &in_group(&work), &[workspace("w1b")], "now"), "under its own project");
    refused(arrange(&db, &ProjectContainer::Project { id: "p2".into() }, &[workspace("w1b")], "now"), "under its own project");
    refused(arrange(&db, &p1, &[workspace("f1")], "now"), "can't go inside a project");
    refused(arrange(&db, &p1, &[project("p2")], "now"), "only its own checkouts");
    let (layout, _) = arrange(&db, &p1, &[workspace("w1b"), workspace("w1")], "now").unwrap();
    assert_eq!(order(&db, Holder::Project("p1".into())), vec!["w:w1b", "w:w1"]);
    assert!(layout.places.iter().all(|place| place.group_id.is_none()), "checkouts never record a group");
    assert_eq!(order(&db, Holder::Root), vec![format!("g:{work}")], "checkouts never show at the top level");
}

#[test]
fn unknown_ids_and_containers_are_refused_and_write_nothing() {
    let db = database();
    refused(arrange(&db, &in_group("ghost"), &[project("p1")], "now"), "no longer exists");
    refused(arrange(&db, &ProjectContainer::Project { id: "ghost".into() }, &[], "now"), "no longer exists");
    refused(arrange(&db, &ProjectContainer::Root, &[project("p1"), project("ghost")], "now"), "no longer exists");
    refused(arrange(&db, &ProjectContainer::Root, &[workspace("ghost")], "now"), "no longer exists");
    refused(arrange(&db, &ProjectContainer::Root, &[group("ghost")], "now"), "no longer exists");
    let too_many = vec![project("p1"); MAX_ARRANGED_PROJECT_ITEMS + 1];
    refused(arrange(&db, &ProjectContainer::Root, &too_many, "now"), "up to");
    assert_eq!(layout(&db).unwrap(), ProjectLayout::default(), "a refused arrange wrote nothing");
}

#[test]
fn groups_nest_at_most_the_maximum_depth() {
    let db = database();
    let mut parent = None;
    let mut chain = Vec::new();
    for level in 0..MAX_PROJECT_GROUP_DEPTH {
        let id = new_group(&db, &format!("L{level}"), parent.as_deref());
        chain.push(id.clone());
        parent = Some(id);
    }
    refused(create_group(&db, "Too deep", parent.as_deref(), None, None, "now"), "nest at most");
    let pair = new_group(&db, "Pair", None);
    new_group(&db, "Inner", Some(&pair));
    // The pair is two levels: under level 15 it would reach 17.
    refused(arrange(&db, &in_group(&chain[MAX_PROJECT_GROUP_DEPTH - 2]), &[group(&pair)], "now"), "nest at most");
    arrange(&db, &in_group(&chain[MAX_PROJECT_GROUP_DEPTH - 3]), &[group(&pair)], "now").unwrap();
}

#[test]
fn deleting_a_group_puts_its_contents_in_its_place_and_deletes_nothing_else() {
    let db = database();
    let code = new_group(&db, "Code", None);
    let work = new_group(&db, "Work", Some(&code));
    let tail = new_group(&db, "Tail", Some(&code));
    let inner = new_group(&db, "Inner", Some(&work));
    arrange(&db, &in_group(&code), &[workspace("f2")], "now").unwrap();
    arrange(&db, &in_group(&work), &[project("p1"), group(&inner), workspace("f1")], "now").unwrap();
    // p2 is only folded, inside Work: it has no position.
    arrange(&db, &in_group(&work), &[project("p2")], "now").unwrap();
    db.execute("UPDATE project_places SET position=NULL WHERE project_id='p2'", []).unwrap();
    assert_eq!(order(&db, Holder::Group(code.clone())), vec!["w:f2".to_owned(), format!("g:{work}"), format!("g:{tail}")]);

    let (layout, changed) = delete_group(&db, &work, "now").unwrap();
    assert!(changed);
    assert_eq!(
        order(&db, Holder::Group(code.clone())),
        vec!["w:f2".to_owned(), "p:p1".to_owned(), format!("g:{inner}"), "w:f1".to_owned(), format!("g:{tail}")],
        "the contents take the group's place, in order"
    );
    assert!(!layout.groups.iter().any(|group| group.id == work));
    let p2 = layout.places.iter().find(|place| place.item == project("p2")).unwrap();
    assert_eq!(p2.group_id.as_deref(), Some(code.as_str()), "a folded-only place follows too");
    let counts: (i64, i64) = db.query_row("SELECT (SELECT COUNT(*) FROM projects), (SELECT COUNT(*) FROM workspaces)", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(counts, (2, 5), "no project or workspace was deleted");
    refused(delete_group(&db, &work, "now"), "no longer exists");

    delete_group(&db, &code, "now").unwrap();
    assert_eq!(order(&db, Holder::Root), vec!["w:f2".to_owned(), "p:p1".to_owned(), format!("g:{inner}"), "w:f1".to_owned(), format!("g:{tail}")]);
}

#[test]
fn folding_is_kept_without_arranging() {
    let db = database();
    let work = new_group(&db, "Work", None);
    let (layout, changed) = set_collapsed(&db, &group(&work), true).unwrap();
    assert!(changed);
    assert!(layout.groups[0].collapsed);
    let (layout, changed) = set_collapsed(&db, &project("p1"), true).unwrap();
    assert!(changed);
    let place = layout.places.iter().find(|place| place.item == project("p1")).unwrap();
    assert_eq!((place.position, place.collapsed, place.group_id.as_deref()), (None, true, None));
    assert_eq!(order(&db, Holder::Root), vec![format!("g:{work}")], "folding never arranges");
    let (_, changed) = set_collapsed(&db, &project("p1"), true).unwrap();
    assert!(!changed);
    set_collapsed(&db, &workspace("f1"), true).unwrap();
    arrange(&db, &in_group(&work), &[project("p1")], "now").unwrap();
    let place = layout_place(&db, &project("p1"));
    assert!(place.collapsed, "arranging keeps the fold");
    assert_eq!(place.position, Some(0));
    refused(set_collapsed(&db, &group("ghost"), true), "no longer exists");
    refused(set_collapsed(&db, &project("ghost"), true), "no longer exists");
    refused(set_collapsed(&db, &workspace("ghost"), true), "no longer exists");
}

fn layout_place(db: &Connection, target: &ProjectItem) -> ProjectPlace {
    layout(db).unwrap().places.into_iter().find(|place| &place.item == target).unwrap()
}

#[test]
fn a_deleted_project_or_workspace_takes_its_place_with_it() {
    let db = database();
    let work = new_group(&db, "Work", None);
    arrange(&db, &in_group(&work), &[project("p2"), workspace("f2"), workspace("f1")], "now").unwrap();
    db.execute("DELETE FROM workspaces WHERE id='w2'", []).unwrap();
    db.execute("DELETE FROM projects WHERE id='p2'", []).unwrap();
    db.execute("DELETE FROM workspaces WHERE id='f2'", []).unwrap();
    assert_eq!(order(&db, Holder::Group(work)), vec!["w:f1"]);
    let places: i64 = db.query_row("SELECT COUNT(*) FROM project_places", [], |row| row.get(0)).unwrap();
    assert_eq!(places, 1, "the cascade removed the rows");
}

#[test]
fn reads_skip_places_whose_item_is_gone_with_foreign_keys_off() {
    let db = database();
    arrange(&db, &ProjectContainer::Root, &[project("p2"), workspace("f1")], "now").unwrap();
    db.execute_batch("PRAGMA foreign_keys=OFF; DELETE FROM projects WHERE id='p2'; PRAGMA foreign_keys=ON;").unwrap();
    let layout = layout(&db).unwrap();
    assert_eq!(layout.places.len(), 1);
    assert_eq!(order(&db, Holder::Root), vec!["w:f1"]);
}

#[test]
fn a_hand_written_parent_loop_cannot_hang_a_read_or_a_move() {
    let db = database();
    let a = new_group(&db, "A", None);
    let b = new_group(&db, "B", Some(&a));
    db.execute("UPDATE project_groups SET parent_id=?1 WHERE id=?2", params![b, a]).unwrap();
    let parents = parents(&db).unwrap();
    assert!(depth(&parents, &a) <= 2);
    assert!(height(&parents, &a) <= 2);
    assert!(is_within(&parents, &a, &b));
    assert!(!is_within(&parents, &a, "elsewhere"));
    layout(&db).unwrap();
    refused(arrange(&db, &in_group(&a), &[group(&b)], "now"), "inside itself");
}

#[test]
fn the_migration_installs_both_tables_on_an_existing_database() {
    let db = database();
    for table in ["project_groups", "project_places"] {
        let exists: bool = db
            .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [table], |row| row.get(0))
            .unwrap();
        assert!(exists, "{table}");
    }
    let invalid = db.execute("INSERT INTO project_places(project_id, workspace_id, position) VALUES('p1','w1',0)", []);
    assert!(invalid.is_err(), "a place holds exactly one item");
    let empty = db.execute("INSERT INTO project_places(position) VALUES(0)", []);
    assert!(empty.is_err(), "a place holds exactly one item");
}

/// One random step against the seeded database.
#[derive(Debug, Clone)]
enum Step {
    Create { parent: usize, index: Option<u32> },
    Delete(usize),
    MoveGroup { group: usize, into: usize },
    MoveItem { item: usize, into: usize },
    Fold { item: usize, collapsed: bool },
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        (0usize..8, proptest::option::of(0u32..6)).prop_map(|(parent, index)| Step::Create { parent, index }),
        (0usize..8).prop_map(Step::Delete),
        (0usize..8, 0usize..9).prop_map(|(group, into)| Step::MoveGroup { group, into }),
        (0usize..4, 0usize..9).prop_map(|(item, into)| Step::MoveItem { item, into }),
        (0usize..4, any::<bool>()).prop_map(|(item, collapsed)| Step::Fold { item, collapsed }),
    ]
}

/// Every group reaches the top level without a loop and within the depth
/// limit; positions in each container are 0..n with no repeats; no project or
/// folder is lost.
fn assert_sound(db: &Connection) {
    let layout = layout(db).unwrap();
    let parents = parents(db).unwrap();
    for group in &layout.groups {
        let mut seen = HashSet::new();
        let mut at = Some(group.id.clone());
        let mut levels = 0;
        while let Some(id) = at {
            assert!(seen.insert(id.clone()), "a loop through {id}");
            assert!(parents.contains_key(&id), "a parent that is gone: {id}");
            levels += 1;
            at = parents[&id].clone();
        }
        assert!(levels <= MAX_PROJECT_GROUP_DEPTH);
    }
    let mut holders: Vec<Holder> = vec![Holder::Root, Holder::Project("p1".into()), Holder::Project("p2".into())];
    holders.extend(layout.groups.iter().map(|group| Holder::Group(group.id.clone())));
    for holder in holders {
        let ids = children(db, &holder).unwrap();
        let unique: HashSet<_> = ids.iter().collect();
        assert_eq!(unique.len(), ids.len(), "{holder:?} lists a child twice");
        let positions: Vec<i64> = ids
            .iter()
            .map(|child| match child.kind {
                ProjectItemKind::Group => db.query_row("SELECT position FROM project_groups WHERE id=?1", [&child.id], |row| row.get(0)).unwrap(),
                ProjectItemKind::Project => db.query_row("SELECT position FROM project_places WHERE project_id=?1", [&child.id], |row| row.get(0)).unwrap(),
                ProjectItemKind::Workspace => db.query_row("SELECT position FROM project_places WHERE workspace_id=?1", [&child.id], |row| row.get(0)).unwrap(),
            })
            .collect();
        assert_eq!(positions, (0..ids.len() as i64).collect::<Vec<_>>(), "{holder:?} positions are not dense");
    }
    let counts: (i64, i64) = db.query_row("SELECT (SELECT COUNT(*) FROM projects), (SELECT COUNT(*) FROM workspaces)", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
    assert_eq!(counts, (2, 5));
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 96, ..ProptestConfig::default() })]

    #[test]
    fn any_sequence_of_steps_keeps_the_layout_sound(steps in proptest::collection::vec(step(), 1..40)) {
        let db = database();
        let items = [project("p1"), project("p2"), workspace("f1"), workspace("f2")];
        for step in steps {
            let groups: Vec<String> = layout(&db).unwrap().groups.into_iter().map(|group| group.id).collect();
            let container = |index: usize| -> ProjectContainer {
                groups.get(index).map_or(ProjectContainer::Root, |id| in_group(id))
            };
            // Refusals are expected; what matters is that the store stays sound.
            let outcome = match step {
                Step::Create { parent, index } => create_group(&db, "G", groups.get(parent).map(String::as_str), index, None, "now").map(|_| ()),
                Step::Delete(index) => match groups.get(index) {
                    Some(id) => delete_group(&db, id, "now").map(|_| ()),
                    None => Ok(()),
                },
                Step::MoveGroup { group: index, into } => match groups.get(index) {
                    Some(id) => arrange(&db, &container(into), &[group(id)], "now").map(|_| ()),
                    None => Ok(()),
                },
                Step::MoveItem { item: index, into } => arrange(&db, &container(into), &[items[index].clone()], "now").map(|_| ()),
                Step::Fold { item: index, collapsed } => set_collapsed(&db, &items[index], collapsed).map(|_| ()),
            };
            match outcome {
                Ok(()) | Err(BridgeError::Invalid(_)) => {}
                Err(other) => panic!("a step may be refused, never fail: {other:?}"),
            }
            assert_sound(&db);
        }
    }
}
