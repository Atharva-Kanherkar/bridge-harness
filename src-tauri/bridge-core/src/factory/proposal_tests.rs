use super::*;
use crate::factory::machine::RiskClass;
use serde_json::json;

fn task(key: &str, depends_on: &[&str]) -> Value {
    json!({
        "key": key,
        "title": format!("Do {key}"),
        "description": format!("Build the {key} part."),
        "risk": "low",
        "dependsOn": depends_on,
        "acceptance": [format!("{key} works")]
    })
}

fn blueprint_json(tasks: Vec<Value>) -> Value {
    json!({
        "version": 1,
        "title": "Ship onboarding",
        "goal": "New users reach a first chat in 60 seconds.",
        "summary": "Three steps, one screen.",
        "acceptanceCriteria": ["A new user sees a chat in 60s"],
        "outOfScope": ["Team invites"],
        "tasks": tasks
    })
}

fn prototype_json() -> Value {
    json!({
        "version": 1,
        "title": "Wizard",
        "summary": "A three-step wizard.",
        "approach": "Reuse the existing dialog.",
        "tradeoffs": ["More clicks"],
        "estimatedTasks": 3
    })
}

fn fenced(fence: &str, body: &str) -> String {
    format!("Here is the plan.\n\n```{fence}\n{body}\n```\n\nLet me know.\n")
}

fn blueprint_reply(value: &Value) -> String {
    fenced(BLUEPRINT_FENCE, &serde_json::to_string_pretty(value).unwrap())
}

fn strict() -> Pinned<Blueprint> {
    blueprint::blueprint_from_json(&blueprint_json(vec![task("db", &[]), task("api", &["db"])]).to_string()).unwrap()
}

fn codes(notes: &[Note]) -> Vec<&'static str> {
    notes.iter().map(|note| note.code).collect()
}

fn paths(notes: &[Note]) -> Vec<&str> {
    notes.iter().map(|note| note.path.as_str()).collect()
}

/// Paths in sorted order, for notes whose order follows JSON object order.
fn sorted_paths(notes: &[Note]) -> Vec<&str> {
    let mut paths = paths(notes);
    paths.sort_unstable();
    paths
}

/// A reply that reads clean, with only the listed repairs, to the strict
/// document's hash.
#[track_caller]
fn repaired_to_strict(reply: &str, expected: &[&str]) {
    let checked = check_blueprint(reply);
    assert!(checked.problems.is_empty(), "{:#?}", checked.problems);
    let mut got = codes(&checked.repairs);
    got.dedup();
    assert_eq!(got, expected, "{:#?}", checked.repairs);
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
}

#[track_caller]
fn refused(reply: &str) -> Checked<Blueprint> {
    let checked = check_blueprint(reply);
    assert!(checked.pinned.is_none(), "accepted: {:#?}", checked.repairs);
    assert!(!checked.problems.is_empty());
    checked
}

fn two_tasks() -> Value {
    blueprint_json(vec![task("db", &[]), task("api", &["db"])])
}

// ---------------------------------------------------------------------------
// Finding the block

#[test]
fn exact_fence_needs_no_repair() {
    repaired_to_strict(&blueprint_reply(&two_tasks()), &[]);
}

#[test]
fn loose_labels_name_the_fence() {
    let body = two_tasks().to_string();
    for info in ["json bridge-factory-blueprint", "Bridge-Factory-Blueprint", "bridge-factory-blueprint extra", "json {bridge-factory-blueprint}"] {
        repaired_to_strict(&fenced(info, &body), &[FENCE_LABEL]);
    }
    // A longer or different word is not our fence.
    for info in ["bridge-factory-blueprint-v2", "xbridge-factory-blueprint", "bridge-factory-prototype"] {
        let checked = refused(&format!("{}{}{}", fenced(info, &body), fenced("json", "{\"a\": 1}"), fenced("json", "{\"b\": 2}")));
        assert_eq!(codes(&checked.problems), ["missing_block"], "{info}");
    }
}

#[test]
fn identical_duplicates_read_once_and_different_ones_are_refused() {
    let one = blueprint_reply(&two_tasks());
    repaired_to_strict(&format!("{one}\nAgain:\n{one}"), &[DUPLICATE_BLOCK]);
    let other = blueprint_reply(&blueprint_json(vec![task("db", &[])]));
    let checked = refused(&format!("{one}\n{other}"));
    assert_eq!(codes(&checked.problems), ["ambiguous_block"]);
}

#[test]
fn one_unlabelled_or_json_block_is_read_when_nothing_is_named() {
    let body = two_tasks().to_string();
    for info in ["", "json", "JSON", "jsonc", "json5"] {
        repaired_to_strict(&fenced(info, &body), &[UNLABELLED_FENCE]);
    }
    // Two of them, or one that is not an object, are not guessed at.
    let checked = refused(&format!("{}{}", fenced("json", &body), fenced("json", &body)));
    assert_eq!(codes(&checked.problems), ["missing_block"]);
    assert_eq!(codes(&refused(&fenced("json", "[1, 2]")).problems), ["missing_block"]);
    assert_eq!(codes(&refused(&fenced("python", &body)).problems), ["missing_block"]);
}

#[test]
fn a_bare_object_reply_is_read() {
    repaired_to_strict(&format!("  {}\n", serde_json::to_string_pretty(&two_tasks()).unwrap()), &[BARE_JSON]);
    // Prose around an unfenced object is not guessed at.
    let checked = refused(&format!("Sure! {}", two_tasks()));
    assert_eq!(codes(&checked.problems), ["missing_block"]);
}

#[test]
fn an_unclosed_block_runs_to_the_end() {
    let body = serde_json::to_string_pretty(&two_tasks()).unwrap();
    repaired_to_strict(&format!("Plan:\n```{BLUEPRINT_FENCE}\n{body}\n"), &[UNCLOSED_FENCE]);
    // A closing run shorter than the opening one leaves the block open; that
    // line is dropped rather than read as JSON.
    repaired_to_strict(&format!("````{BLUEPRINT_FENCE}\n{body}\n```\n"), &[UNCLOSED_FENCE]);
    let checked = refused(&format!("```{BLUEPRINT_FENCE}\n   \n"));
    assert_eq!(codes(&checked.problems), ["unclosed_block"]);
}

#[test]
fn prose_only_is_refused() {
    let checked = refused("I would build a wizard, then an API.");
    assert_eq!(codes(&checked.problems), ["missing_block"]);
    assert_eq!(paths(&checked.problems), [""]);
}

#[test]
fn locate_returns_the_exact_body() {
    let located = locate_block("x\n```bridge-factory-blueprint\n{\"a\": 1}\n```\n", BLUEPRINT_FENCE).unwrap();
    assert_eq!(located.body, "{\"a\": 1}\n");
    assert!(located.repairs.is_empty());
}

// ---------------------------------------------------------------------------
// Relaxed JSON

#[test]
fn comments_and_trailing_commas_are_removed_outside_strings() {
    let (out, repairs) = relax_json("\u{feff}{\n  // a note\n  \"a\": [1, 2,], /* x */ \"b\": {\"c\": 3,},\n}");
    assert_eq!(serde_json::from_str::<Value>(&out).unwrap(), json!({"a": [1, 2], "b": {"c": 3}}));
    assert_eq!(codes(&repairs), [COMMENT_REMOVED, TRAILING_COMMA]);
    assert!(repairs[0].message.contains("2 comments"));
    assert!(repairs[1].message.contains("3 trailing commas"));
}

#[test]
fn strings_are_never_touched() {
    let text = r#"{"url": "https://x.dev/a//b", "odd": "a,}", "quote": "say \"hi, \" // no", "end": "/*"}"#;
    let (out, repairs) = relax_json(text);
    assert_eq!(out, text);
    assert!(repairs.is_empty());
    // A trailing comma after a comment, and a comment before a closing brace.
    let (out, repairs) = relax_json("[1, // last\n]");
    assert_eq!(serde_json::from_str::<Value>(&out).unwrap(), json!([1]));
    assert_eq!(codes(&repairs), [COMMENT_REMOVED, TRAILING_COMMA]);
}

#[test]
fn relaxed_json_reads_in_a_reply() {
    let pretty = serde_json::to_string_pretty(&two_tasks()).unwrap().replace("\"goal\":", "// why\n  \"goal\":");
    let reply = format!("```{BLUEPRINT_FENCE}\n{},\n}}\n```", pretty.strip_suffix("\n}").unwrap());
    repaired_to_strict(&reply, &[COMMENT_REMOVED, TRAILING_COMMA]);
}

// ---------------------------------------------------------------------------
// Reading the document

#[test]
fn a_wrapper_object_is_unwrapped() {
    for wrapper in ["blueprint", "Blueprint", "document"] {
        repaired_to_strict(&blueprint_reply(&json!({ wrapper: two_tasks() })), &[UNWRAPPED]);
    }
    // A wrapper with a sibling is a document with unknown fields.
    let checked = refused(&blueprint_reply(&json!({"blueprint": two_tasks(), "note": "hi"})));
    assert!(codes(&checked.problems).contains(&"missing_field"));
}

#[test]
fn field_names_ignore_case_and_separators() {
    let mut value = two_tasks();
    let root = value.as_object_mut().unwrap();
    let criteria = root.remove("acceptanceCriteria").unwrap();
    root.insert("acceptance_criteria".into(), criteria);
    let out = root.remove("outOfScope").unwrap();
    root.insert("Out-Of-Scope".into(), out);
    let tasks = root["tasks"].as_array_mut().unwrap();
    let depends = tasks[1].as_object_mut().unwrap().remove("dependsOn").unwrap();
    tasks[1].as_object_mut().unwrap().insert("depends_on".into(), depends);
    let checked = check_blueprint(&blueprint_reply(&value));
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
    assert_eq!(codes(&checked.repairs), [KEY_RENAMED, KEY_RENAMED, KEY_RENAMED]);
    assert_eq!(sorted_paths(&checked.repairs), ["Out-Of-Scope", "acceptance_criteria", "tasks[1].depends_on"]);
}

#[test]
fn aliases_with_one_reading_are_renamed() {
    let value = json!({
        "name": "Ship onboarding",
        "objective": "New users reach a first chat in 60 seconds.",
        "description": "Three steps, one screen.",
        "criteria": ["A new user sees a chat in 60s"],
        "nonGoals": ["Team invites"],
        "tasks": [
            {"id": "db", "title": "Do db", "details": "Build the db part.", "riskLevel": "low", "definitionOfDone": ["db works"]},
            {"id": "api", "title": "Do api", "details": "Build the api part.", "risk_class": "low", "blockedBy": ["db"], "acceptance_criteria": ["api works"]}
        ]
    });
    let checked = check_blueprint(&blueprint_reply(&value));
    assert!(checked.problems.is_empty(), "{:#?}", checked.problems);
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
    assert!(codes(&checked.repairs).iter().all(|code| [KEY_RENAMED, VERSION_DEFAULTED].contains(code)));
    // `description` is the summary only when no summary is written.
    let mut both = two_tasks();
    both["description"] = json!("Something else.");
    let checked = check_blueprint(&blueprint_reply(&both));
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
    assert_eq!(codes(&checked.repairs), [FIELD_IGNORED]);
}

#[test]
fn two_spellings_must_agree() {
    let mut same = two_tasks();
    same["acceptance_criteria"] = same["acceptanceCriteria"].clone();
    let checked = check_blueprint(&blueprint_reply(&same));
    assert!(checked.problems.is_empty(), "{:#?}", checked.problems);
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
    let mut different = two_tasks();
    different["acceptance_criteria"] = json!(["Something else"]);
    let checked = refused(&blueprint_reply(&different));
    assert_eq!(codes(&checked.problems), [CONFLICTING_FIELDS]);
    assert_eq!(paths(&checked.problems), ["acceptanceCriteria"]);
}

#[test]
fn unknown_fields_are_dropped_and_never_pinned() {
    let mut value = two_tasks();
    value["autonomyTier"] = json!("L4");
    value["approved"] = json!(true);
    value["tasks"][0]["approver"] = json!("me");
    let checked = check_blueprint(&blueprint_reply(&value));
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.sha256, strict().sha256);
    for word in ["autonomy", "approved", "approver", "L4"] {
        assert!(!pinned.canonical_json.contains(word), "{word}");
    }
    assert_eq!(codes(&checked.repairs), [FIELD_IGNORED, FIELD_IGNORED, FIELD_IGNORED]);
    assert_eq!(sorted_paths(&checked.repairs), ["approved", "autonomyTier", "tasks[0].approver"]);
}

#[test]
fn scalars_are_read_when_they_have_one_meaning() {
    let mut value = two_tasks();
    value.as_object_mut().unwrap().remove("version");
    value["outOfScope"] = json!("Team invites");
    value["tasks"][0]["acceptance"] = json!("db works");
    value["tasks"][1]["dependsOn"] = json!("db");
    let checked = check_blueprint(&blueprint_reply(&value));
    assert!(checked.problems.is_empty(), "{:#?}", checked.problems);
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
    assert_eq!(codes(&checked.repairs), [VERSION_DEFAULTED, LIST_FROM_STRING, LIST_FROM_STRING, LIST_FROM_STRING]);

    let mut value = two_tasks();
    value["version"] = json!("1");
    repaired_to_strict(&blueprint_reply(&value), &[NUMBER_FROM_STRING]);
    let reply = blueprint_reply(&two_tasks()).replace("\"version\": 1", "\"version\": 1.0");
    repaired_to_strict(&reply, &[NUMBER_FROM_STRING]);

    let mut value = two_tasks();
    value["tasks"][0]["acceptance"] = json!(["db works", null]);
    value["acceptanceCriteria"] = json!(null);
    value["tasks"][1]["title"] = json!(42);
    let checked = check_blueprint(&blueprint_reply(&value));
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.document.tasks[1].title, "42");
    assert!(pinned.document.acceptance_criteria.is_empty());
    assert_eq!(codes(&checked.repairs), [NULL_DROPPED, NULL_DROPPED, TEXT_FROM_NUMBER]);
}

#[test]
fn values_without_one_meaning_are_refused_at_their_path() {
    let mut value = two_tasks();
    value["version"] = json!("one");
    value["title"] = json!({"text": "x"});
    value["tasks"][0]["acceptance"] = json!([["nested"]]);
    value["tasks"][1]["dependsOn"] = json!({"db": true});
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(codes(&checked.problems), [INVALID_TYPE, INVALID_TYPE, INVALID_TYPE, INVALID_TYPE]);
    assert_eq!(paths(&checked.problems), ["version", "title", "tasks[0].acceptance[0]", "tasks[1].dependsOn"]);
    // Any version other than 1, once given, is refused.
    let mut value = two_tasks();
    value["version"] = json!(2);
    assert_eq!(codes(&refused(&blueprint_reply(&value)).problems), ["unsupported_version"]);
}

#[test]
fn risk_is_read_in_any_case_and_defaults_to_high() {
    let mut value = two_tasks();
    value["tasks"][0]["risk"] = json!(" Low ");
    value["tasks"][1]["risk"] = json!("LOW");
    let checked = check_blueprint(&blueprint_reply(&value));
    assert_eq!(checked.pinned.unwrap().sha256, strict().sha256);
    assert_eq!(codes(&checked.repairs), [ENUM_CASE, ENUM_CASE]);

    let mut value = two_tasks();
    value["tasks"][0].as_object_mut().unwrap().remove("risk");
    value["tasks"][1]["risk"] = json!(null);
    let checked = check_blueprint(&blueprint_reply(&value));
    let pinned = checked.pinned.unwrap();
    assert!(pinned.document.tasks.iter().all(|task| task.risk == RiskClass::High));
    assert_eq!(codes(&checked.repairs), [RISK_DEFAULTED, RISK_DEFAULTED]);

    let mut value = two_tasks();
    value["tasks"][0]["risk"] = json!("none");
    value["tasks"][1]["risk"] = json!(3);
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(codes(&checked.problems), [INVALID_RISK, INVALID_RISK]);
    assert_eq!(paths(&checked.problems), ["tasks[0].risk", "tasks[1].risk"]);
}

#[test]
fn a_tasks_object_becomes_a_list() {
    let value = json!({
        "version": 1,
        "title": "Ship onboarding",
        "goal": "New users reach a first chat in 60 seconds.",
        "summary": "Three steps, one screen.",
        "acceptanceCriteria": ["A new user sees a chat in 60s"],
        "outOfScope": ["Team invites"],
        "tasks": {
            "api": {"title": "Do api", "description": "Build the api part.", "risk": "low", "dependsOn": ["db"], "acceptance": ["api works"]},
            "db": {"title": "Do db", "description": "Build the db part.", "risk": "low", "acceptance": ["db works"]}
        }
    });
    let checked = check_blueprint(&blueprint_reply(&value));
    assert!(checked.problems.is_empty(), "{:#?}", checked.problems);
    assert_eq!(codes(&checked.repairs), [TASKS_MAP]);
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.document.tasks.iter().map(|task| task.key.as_str()).collect::<Vec<_>>(), ["api", "db"]);
    let listed = blueprint_json(vec![task("api", &["db"]), task("db", &[])]);
    assert_eq!(pinned.sha256, blueprint::blueprint_from_json(&listed.to_string()).unwrap().sha256);
    // A task that names its own key keeps it.
    let mut named = value.clone();
    named["tasks"]["db"]["id"] = json!("db");
    assert!(check_blueprint(&blueprint_reply(&named)).problems.is_empty());
}

#[test]
fn task_keys_are_derived_or_slugged() {
    let mut value = two_tasks();
    value["tasks"][0].as_object_mut().unwrap().remove("key");
    value["tasks"][0]["title"] = json!("Set up the DB!");
    value["tasks"][1]["key"] = json!("API Layer");
    value["tasks"][1]["dependsOn"] = json!(["set-up-the-db"]);
    let checked = check_blueprint(&blueprint_reply(&value));
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.document.tasks[0].key, "set-up-the-db");
    assert_eq!(pinned.document.tasks[1].key, "api-layer");
    assert_eq!(codes(&checked.repairs), [TASK_KEY_FROM_TITLE, TASK_KEY_SLUGGED]);
    assert_eq!(paths(&checked.repairs), ["tasks[0].key", "tasks[1].key"]);

    assert_eq!(slug("  Hello, World -- 2 "), "hello-world-2");
    assert_eq!(slug("--__"), "");
    assert_eq!(slug(&"a".repeat(80)).len(), MAX_KEY_CHARS);
    assert_eq!(slug(&format!("{}--b", "a".repeat(63))), "a".repeat(63));

    // Two keys that slug alike collide.
    let mut value = two_tasks();
    value["tasks"][0]["key"] = json!("API");
    value["tasks"][1]["key"] = json!("api");
    value["tasks"][1]["dependsOn"] = json!([]);
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(codes(&checked.problems), ["duplicate_key"]);
    assert_eq!(paths(&checked.problems), ["tasks[1].key"]);
    // A key with nothing left to slug, and no title to derive one from.
    let mut value = two_tasks();
    value["tasks"][0]["key"] = json!("!!!");
    value["tasks"][1].as_object_mut().unwrap().remove("key");
    value["tasks"][1].as_object_mut().unwrap().remove("title");
    value["tasks"][1]["dependsOn"] = json!([]);
    let checked = refused(&blueprint_reply(&value));
    // Problems found while reading come first, then validation's.
    assert_eq!(codes(&checked.problems), [MISSING_FIELD, MISSING_FIELD, "invalid_key"]);
    assert_eq!(paths(&checked.problems), ["tasks[1].title", "tasks[1].key", "tasks[0].key"]);
}

#[test]
fn dependencies_resolve_in_order() {
    let value = blueprint_json(vec![
        json!({"key": "Data Base", "title": "Database", "risk": "low"}),
        json!({"key": "api", "title": "The API", "risk": "low", "dependsOn": ["Data Base"]}),
        json!({"key": "ui", "title": "Screens", "risk": "low", "dependsOn": ["API", "data base", "the api", "db"]}),
    ]);
    let checked = refused(&blueprint_reply(&value));
    // By original key, then case, then slug, then title (a repeat of "api",
    // dropped); "db" matches nothing.
    let notes: Vec<(&str, &str)> = checked.repairs.iter().filter(|note| note.path.contains("dependsOn")).map(|note| (note.path.as_str(), note.code)).collect();
    assert_eq!(
        notes,
        [
            ("tasks[1].dependsOn[0]", DEPENDENCY_MATCHED),
            ("tasks[2].dependsOn[0]", DEPENDENCY_MATCHED),
            ("tasks[2].dependsOn[1]", DEPENDENCY_MATCHED),
            ("tasks[2].dependsOn[2]", DEPENDENCY_MATCHED),
            ("tasks[2].dependsOn[2]", DEPENDENCY_DEDUPLICATED),
        ]
    );
    assert_eq!(codes(&checked.problems), ["unknown_dependency"]);
    assert_eq!(checked.task_keys, ["data-base", "api", "ui"]);
    let prompt = checked.repair_prompt().unwrap();
    assert!(prompt.contains("Task keys in your Blueprint: data-base, api, ui."), "{prompt}");

    // A title two tasks share matches neither.
    let value = blueprint_json(vec![
        json!({"key": "a", "title": "Same", "risk": "low"}),
        json!({"key": "b", "title": "Same", "risk": "low"}),
        json!({"key": "c", "title": "C", "risk": "low", "dependsOn": ["same"]}),
    ]);
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(codes(&checked.problems), ["unknown_dependency"]);
    assert_eq!(paths(&checked.problems), ["tasks[2].dependsOn[0]"]);
}

#[test]
fn self_and_repeated_dependencies_are_dropped() {
    let value = blueprint_json(vec![task("db", &["db"]), task("api", &["db", "db", "DB"])]);
    let checked = check_blueprint(&blueprint_reply(&value));
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.sha256, strict().sha256);
    assert_eq!(codes(&checked.repairs), [SELF_DEPENDENCY_DROPPED, DEPENDENCY_DEDUPLICATED, DEPENDENCY_MATCHED, DEPENDENCY_DEDUPLICATED]);
}

#[test]
fn cycles_are_still_refused_with_the_keys() {
    let value = blueprint_json(vec![task("a", &["b"]), task("b", &["a"])]);
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(codes(&checked.problems), ["cyclic_dependencies"]);
    assert!(checked.repair_prompt().unwrap().contains("Task keys in your Blueprint: a, b."));
}

#[test]
fn github_urls_read_as_owner_and_name() {
    let mut value = two_tasks();
    value["tasks"][0]["repo"] = json!("https://github.com/acme/web.git");
    value["tasks"][1]["repository"] = json!("");
    let checked = check_blueprint(&blueprint_reply(&value));
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.document.tasks[0].repo.as_deref(), Some("acme/web"));
    assert_eq!(pinned.document.tasks[1].repo, None);
    assert_eq!(codes(&checked.repairs), [REPO_FROM_URL, KEY_RENAMED, NULL_DROPPED]);
    let mut value = two_tasks();
    value["tasks"][0]["repo"] = json!("-rf/x");
    assert_eq!(codes(&refused(&blueprint_reply(&value)).problems), ["invalid_repo"]);
}

#[test]
fn every_problem_is_reported_at_once() {
    let mut value = blueprint_json(vec![task("db", &["nope"]), task("API!", &[]), task("db", &[])]);
    value["goal"] = json!("  ");
    value["summary"] = json!("x".repeat(blueprint::MAX_TEXT_CHARS + 1));
    value["outOfScope"] = json!(vec!["x"; blueprint::MAX_LIST_ITEMS + 1]);
    value["tasks"][1]["risk"] = json!("extreme");
    value["tasks"][2]["repo"] = json!("not a repo");
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(
        codes(&checked.problems),
        ["invalid_risk", "empty_text", "text_too_long", "too_many_items", "duplicate_key", "unknown_dependency", "invalid_repo"]
    );
    assert_eq!(paths(&checked.problems), ["tasks[1].risk", "goal", "summary", "outOfScope", "tasks[2].key", "tasks[0].dependsOn[0]", "tasks[2].repo"]);
    // The first problem is the typed error.
    assert_eq!(checked.error.as_ref().map(BlueprintError::code), Some("invalid_risk"));
    let prompt = checked.repair_prompt().unwrap();
    for problem in &checked.problems {
        assert!(prompt.contains(&format!("- {}: {}", problem.path, problem.message)), "{prompt}");
    }
    assert!(prompt.contains("```bridge-factory-blueprint"));
    assert!(prompt.contains("Task keys in your Blueprint: db, api, db."));
}

#[test]
fn no_tasks_and_missing_fields_are_refused() {
    let checked = refused(&blueprint_reply(&json!({"title": "T"})));
    assert_eq!(codes(&checked.problems), [MISSING_FIELD, MISSING_FIELD, MISSING_FIELD]);
    assert_eq!(paths(&checked.problems), ["goal", "summary", "tasks"]);
    let checked = refused(&blueprint_reply(&blueprint_json(vec![])));
    assert_eq!(codes(&checked.problems), ["no_tasks"]);
    let tasks: Vec<Value> = (0..=blueprint::MAX_TASKS).map(|index| task(&format!("t{index}"), &[])).collect();
    assert_eq!(codes(&refused(&blueprint_reply(&blueprint_json(tasks))).problems), ["too_many_tasks"]);
    let checked = refused(&blueprint_reply(&json!([1])));
    assert_eq!(codes(&checked.problems), [INVALID_TYPE]);
    let checked = refused(&format!("```{BLUEPRINT_FENCE}\n{{\"title\": \n```"));
    assert_eq!(codes(&checked.problems), ["invalid_json"]);
}

#[test]
fn an_oversized_block_is_refused_before_reading() {
    let reply = fenced(BLUEPRINT_FENCE, &format!("{{\"title\": \"{}\"}}", "x".repeat(MAX_BLOCK_BYTES)));
    assert_eq!(codes(&refused(&reply).problems), ["too_large"]);
}

#[test]
fn prototype_takes_read_forgivingly() {
    let strict = blueprint::prototype_from_json(&prototype_json().to_string()).unwrap();
    let value = json!({"take": {"name": "Wizard", "summary": "A three-step wizard.", "plan": "Reuse the existing dialog.", "tradeoffs": "More clicks", "estimate": "3"}});
    let checked = check_prototype(&fenced("json", &value.to_string()));
    assert!(checked.problems.is_empty(), "{:#?}", checked.problems);
    assert_eq!(checked.pinned.as_ref().unwrap().sha256, strict.sha256);
    let mut got = codes(&checked.repairs);
    got.sort_unstable();
    got.dedup();
    assert_eq!(got, [KEY_RENAMED, LIST_FROM_STRING, NUMBER_FROM_STRING, UNLABELLED_FENCE, UNWRAPPED, VERSION_DEFAULTED]);

    let mut value = prototype_json();
    value["estimatedTasks"] = json!(999);
    value["approach"] = json!("");
    let checked = check_prototype(&fenced(PROTOTYPE_FENCE, &value.to_string()));
    assert_eq!(codes(&checked.problems), ["empty_text", "too_many_estimated_tasks"]);
    assert_eq!(paths(&checked.problems), ["approach", "estimatedTasks"]);
    let prompt = checked.repair_prompt().unwrap();
    assert!(prompt.contains("prototype take") && prompt.contains("```bridge-factory-prototype"), "{prompt}");
    assert!(!prompt.contains("Task keys"));
    // A Blueprint block is not a prototype take.
    assert_eq!(codes(&check_prototype(&blueprint_reply(&two_tasks())).problems), ["missing_block"]);
}

#[test]
fn refusal_carries_the_prompt_and_first_code() {
    let mut value = two_tasks();
    value["tasks"][1]["dependsOn"] = json!(["nope"]);
    let checked = refused(&blueprint_reply(&value));
    let refusal = checked.refusal().unwrap();
    assert_eq!(refusal.code(), "unknown_dependency");
    assert_eq!(refusal.to_string(), checked.repair_prompt().unwrap());
    assert!(check_blueprint(&blueprint_reply(&two_tasks())).refusal().is_none());
}

#[test]
fn parse_keeps_its_signature_with_the_first_problem() {
    let mut value = two_tasks();
    value["tasks"][1]["dependsOn"] = json!(["nope"]);
    assert_eq!(
        blueprint::parse_blueprint(&blueprint_reply(&value)),
        Err(BlueprintError::UnknownDependency { task: "api".into(), dependency: "nope".into() })
    );
    assert_eq!(blueprint::parse_blueprint(&blueprint_reply(&two_tasks())).unwrap().sha256, strict().sha256);
}

#[test]
fn report_is_kind_independent() {
    let report = check(Kind::Blueprint, &blueprint_reply(&two_tasks()));
    assert!(report.valid && report.repair_prompt.is_none());
    assert_eq!(report.sha256.as_deref(), Some(strict().sha256.as_str()));
    assert_eq!(report.canonical_json.as_deref(), Some(strict().canonical_json.as_str()));
    let report = check(Kind::Prototype, "nothing");
    assert!(!report.valid && report.sha256.is_none());
    assert!(report.repair_prompt.unwrap().contains("prototype take"));
    assert_eq!(Kind::from(FactoryRevisionKind::Blueprint), Kind::Blueprint);
    assert_eq!(Kind::from(FactoryRevisionKind::PrototypeTake), Kind::Prototype);
}

// ---------------------------------------------------------------------------
// Instructions

/// Every key of a serialized document, at any depth.
fn field_names(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(object) => {
            for (name, inner) in object {
                out.insert(name.clone());
                field_names(inner, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| field_names(item, out)),
        _ => {}
    }
}

#[test]
fn instruction_examples_read_clean() {
    let text = proposal_instructions(Kind::Blueprint);
    let checked = check_blueprint(&text);
    assert!(checked.repairs.is_empty() && checked.problems.is_empty(), "{:#?} {:#?}", checked.repairs, checked.problems);
    assert_eq!(checked.pinned.unwrap().document, example_blueprint());
    let text = proposal_instructions(Kind::Prototype);
    let checked = check_prototype(&text);
    assert!(checked.repairs.is_empty() && checked.problems.is_empty(), "{:#?} {:#?}", checked.repairs, checked.problems);
    assert_eq!(checked.pinned.unwrap().document, example_prototype());
}

#[test]
fn instructions_name_every_field_and_the_limits() {
    for (kind, example) in [
        (Kind::Blueprint, serde_json::to_value(example_blueprint()).unwrap()),
        (Kind::Prototype, serde_json::to_value(example_prototype()).unwrap()),
    ] {
        let text = proposal_instructions(kind);
        let mut names = BTreeSet::new();
        field_names(&example, &mut names);
        for name in &names {
            assert!(text.contains(&format!("- {name} (")), "{kind:?} does not describe {name}");
        }
        for limit in [bridge_protocol::messages::MAX_FACTORY_TITLE_CHARS, blueprint::MAX_TEXT_CHARS, blueprint::MAX_LIST_ITEMS, blueprint::MAX_ITEM_CHARS, blueprint::MAX_TASKS] {
            assert!(text.contains(&limit.to_string()), "{kind:?} lacks {limit}");
        }
        assert!(text.contains(kind.fence()) && text.contains(CHECK_TOOL));
        // Exactly one fenced block, so the instructions never read as two.
        assert_eq!(text.matches("```").count(), 2, "{text}");
    }
    let text = proposal_instructions(Kind::Blueprint);
    assert!(text.contains(&format!("1 to {} characters of a-z", blueprint::MAX_KEY_CHARS)));
    for risk in RISKS {
        assert!(text.contains(&format!("\"{risk}\"")), "{risk}");
    }
    // Every field the reader knows is described, and nothing else.
    let described: BTreeSet<&str> = BLUEPRINT_FIELDS.iter().chain(TASK_FIELDS).map(|field| field.name).collect();
    for name in &described {
        assert!(text.contains(&format!("- {name} (")), "{name}");
    }
    assert!(example_blueprint().tasks.iter().any(|task| task.repo.is_some()), "the example shows repo");
}

#[test]
fn the_repair_prompt_is_bounded() {
    let mut value = two_tasks();
    for index in 0..60 {
        value["tasks"].as_array_mut().unwrap().push(json!({"key": format!("t{index}"), "title": "x", "risk": "nope".repeat(500)}));
    }
    let checked = refused(&blueprint_reply(&value));
    assert_eq!(checked.problems.len(), 60);
    let prompt = checked.repair_prompt().unwrap();
    assert_eq!(prompt.lines().filter(|line| line.starts_with("- tasks[")).count(), MAX_PROMPT_PROBLEMS);
    assert!(prompt.contains(&format!("- and {} more problems", 60 - MAX_PROMPT_PROBLEMS)));
    assert!(prompt.lines().all(|line| line.chars().count() <= MAX_PROMPT_LINE_CHARS), "{prompt}");
}

#[test]
fn the_wire_answer_carries_the_document_and_notes() {
    let mut value = two_tasks();
    value["tasks"][0]["risk"] = json!("LOW");
    let answer = proposal_check(&wire::ProposalCheckParams { kind: FactoryRevisionKind::Blueprint, reply: blueprint_reply(&value) }).unwrap();
    assert!(answer.valid && answer.problems.is_empty() && answer.repair_prompt.is_none());
    assert_eq!(answer.sha256.as_deref(), Some(strict().sha256.as_str()));
    assert_eq!(answer.document, Some(serde_json::from_str::<Value>(&strict().canonical_json).unwrap()));
    assert_eq!(answer.repairs, [wire::FactoryProposalNote { path: "tasks[0].risk".into(), code: ENUM_CASE.into(), message: "Read \"LOW\" as \"low\".".into() }]);

    let answer = proposal_check(&wire::ProposalCheckParams { kind: FactoryRevisionKind::PrototypeTake, reply: "no".into() }).unwrap();
    assert!(!answer.valid && answer.sha256.is_none() && answer.document.is_none());
    assert_eq!(answer.problems[0].code, "missing_block");
    assert!(answer.repair_prompt.unwrap().contains("bridge-factory-prototype"));

    let huge = "x".repeat(wire::MAX_FACTORY_PROPOSAL_REPLY_BYTES + 1);
    let error = proposal_check(&wire::ProposalCheckParams { kind: FactoryRevisionKind::Blueprint, reply: huge }).unwrap_err();
    assert_eq!(error.code(), "reply_too_large");

    let answer = instructions(&wire::ProposalInstructionsParams { kind: FactoryRevisionKind::Blueprint });
    assert_eq!(answer.fence, BLUEPRINT_FENCE);
    assert_eq!(answer.instructions, proposal_instructions(Kind::Blueprint));
    // Params refuse fields they don't know.
    assert!(serde_json::from_value::<wire::ProposalCheckParams>(json!({"kind": "blueprint", "reply": "", "store": true})).is_err());
    assert!(serde_json::from_value::<wire::ProposalInstructionsParams>(json!({"kind": "prototypeTake", "x": 1})).is_err());
}

// ---------------------------------------------------------------------------
// Corpus: replies seen from models, each with what Bridge must make of it

#[test]
fn the_corpus_reads_as_expected() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../testing/evals/factory-proposals/corpus");
    let mut checked = 0;
    let mut entries: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|entry| entry.unwrap().path()).collect();
    entries.sort();
    for path in entries.iter().filter(|path| path.extension().is_some_and(|extension| extension == "md")) {
        let reply = std::fs::read_to_string(path).unwrap();
        let expect: Value = serde_json::from_str(&std::fs::read_to_string(path.with_extension("expect.json")).unwrap()).unwrap();
        let kind = match expect["kind"].as_str() {
            Some("blueprint") => Kind::Blueprint,
            Some("prototypeTake") => Kind::Prototype,
            other => panic!("{}: kind {other:?}", path.display()),
        };
        let report = check(kind, &reply);
        let set = |notes: &[Note]| notes.iter().map(|note| note.code.to_owned()).collect::<BTreeSet<String>>();
        let wanted = |key: &str| expect[key].as_array().unwrap().iter().map(|code| code.as_str().unwrap().to_owned()).collect::<BTreeSet<String>>();
        let name = path.file_name().unwrap().to_string_lossy();
        assert_eq!(report.valid, expect["valid"].as_bool().unwrap(), "{name}: {:#?}", report.problems);
        assert_eq!(set(&report.repairs), wanted("repairs"), "{name} repairs");
        assert_eq!(set(&report.problems), wanted("problems"), "{name} problems");
        checked += 1;
    }
    assert!(checked >= 10, "the corpus has {checked} replies");
}

#[test]
fn lists_where_prose_or_a_count_belongs_read_one_way() {
    let mut value = prototype_json();
    value["approach"] = json!(["Reuse the existing dialog.", "Add three steps."]);
    value["estimatedTasks"] = json!(["Dialog", {"task": "Steps"}, "Tests"]);
    let checked = check_prototype(&fenced(PROTOTYPE_FENCE, &value.to_string()));
    let pinned = checked.pinned.unwrap();
    assert_eq!(pinned.document.approach, "Reuse the existing dialog.\nAdd three steps.");
    assert_eq!(pinned.document.estimated_tasks, 3);
    assert_eq!(codes(&checked.repairs), [TEXT_FROM_LIST, COUNT_FROM_LIST]);
    // A title is not prose: a list there has no one reading.
    let mut value = prototype_json();
    value["title"] = json!(["Wizard", "Dialog"]);
    value["estimatedTasks"] = json!([]);
    let checked = check_prototype(&fenced(PROTOTYPE_FENCE, &value.to_string()));
    assert_eq!(codes(&checked.problems), [INVALID_TYPE, INVALID_TYPE]);
    assert_eq!(paths(&checked.problems), ["title", "estimatedTasks"]);
    // Nor is a list holding objects.
    let mut value = two_tasks();
    value["summary"] = json!([{"step": 1}]);
    assert_eq!(codes(&refused(&blueprint_reply(&value)).problems), [INVALID_TYPE]);
}
