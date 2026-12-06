use super::*;
use serde_json::{json, Value};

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

fn fenced(fence: &str, body: &str) -> String {
    format!("Here is the plan.\n\n```{fence}\n{body}\n```\n\nLet me know.\n")
}

fn reply(value: &Value) -> String {
    fenced(BLUEPRINT_FENCE, &serde_json::to_string_pretty(value).unwrap())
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

#[test]
fn parses_one_blueprint_block_and_ignores_prose() {
    let value = blueprint_json(vec![task("db", &[]), task("api", &["db"]), task("ui", &["api", "db"])]);
    let text = format!(
        "I thought about it.\n\n```json\n{{\"not\": \"this\"}}\n```\n\n```{PROTOTYPE_FENCE}\n{{\"also\": \"ignored\"}}\n```\n{}",
        reply(&value)
    );
    let pinned = parse_blueprint(&text).unwrap();
    assert_eq!(pinned.document.tasks.len(), 3);
    assert_eq!(pinned.document.tasks[2].depends_on, vec!["api", "db"]);
    assert_eq!(pinned.document.tasks[0].risk, RiskClass::Low);
    assert_eq!(pinned.sha256, sha256_hex(pinned.canonical_json.as_bytes()));
    assert!(super::super::canonical::is_sha256_hex(&pinned.sha256));
    // Prose that looks like JSON outside the fence changes nothing.
    let noisy = format!("{{\"tasks\": []}}\n{}\nversion: 2", reply(&value));
    assert_eq!(parse_blueprint(&noisy).unwrap().sha256, pinned.sha256);
}

#[test]
fn fences_follow_commonmark_rules() {
    let body = serde_json::to_string(&blueprint_json(vec![task("a", &[])])).unwrap();
    // Tildes, longer runs, up to three spaces of indent, trailing spaces.
    for text in [
        format!("~~~{BLUEPRINT_FENCE}\n{body}\n~~~\n"),
        format!("````{BLUEPRINT_FENCE}\n{body}\n`````\n"),
        format!("   ```{BLUEPRINT_FENCE}  \n{body}\n   ```   \n"),
        format!("```{BLUEPRINT_FENCE}\r\n{body}\r\n```\r\n"),
        format!("```{BLUEPRINT_FENCE}\n{body}\n```"),
    ] {
        assert!(parse_blueprint(&text).is_ok(), "{text:?}");
    }
    // A shorter or different closing marker does not close the block.
    assert_eq!(
        extract_block(&format!("````{BLUEPRINT_FENCE}\n{body}\n```\n"), BLUEPRINT_FENCE),
        Err(BlueprintError::UnclosedBlock { fence: BLUEPRINT_FENCE })
    );
    assert_eq!(
        extract_block(&format!("```{BLUEPRINT_FENCE}\n{body}\n~~~\n"), BLUEPRINT_FENCE),
        Err(BlueprintError::UnclosedBlock { fence: BLUEPRINT_FENCE })
    );
    // Four spaces of indent is a code block, not a fence.
    assert_eq!(
        extract_block(&format!("    ```{BLUEPRINT_FENCE}\n{body}\n    ```\n"), BLUEPRINT_FENCE),
        Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE })
    );
    // The info string must be exactly the fence name.
    for info in [format!("{BLUEPRINT_FENCE}-v2"), format!("{BLUEPRINT_FENCE} extra"), "json".to_owned(), format!("x{BLUEPRINT_FENCE}")] {
        assert_eq!(
            extract_block(&format!("```{info}\n{body}\n```\n"), BLUEPRINT_FENCE),
            Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }),
            "{info}"
        );
    }
    // A fence line inside another block is content, not a new block.
    let nested = format!("```markdown\n```{BLUEPRINT_FENCE}\n{body}\n```\n");
    assert_eq!(extract_block(&nested, BLUEPRINT_FENCE), Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }));
    // A backtick fence whose info string holds a backtick is not a fence.
    assert_eq!(
        extract_block(&format!("```{BLUEPRINT_FENCE}`\n{body}\n```\n"), BLUEPRINT_FENCE),
        Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE })
    );
    // Two backticks are not a fence either.
    assert_eq!(
        extract_block(&format!("``{BLUEPRINT_FENCE}\n{body}\n``\n"), BLUEPRINT_FENCE),
        Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE })
    );
    // An unclosed block of another kind does not hide or break ours.
    let other_open = format!("```{BLUEPRINT_FENCE}\n{body}\n```\n```json\n{{}}\n");
    assert!(extract_block(&other_open, BLUEPRINT_FENCE).is_ok());
    assert_eq!(extract_block("```\n```", BLUEPRINT_FENCE), Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }));
    assert_eq!(extract_block("", BLUEPRINT_FENCE), Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }));
}

#[test]
fn proposals_read_what_strict_extraction_refuses() {
    // Lessons and verdicts read through the strict `extract_block`;
    // proposals through the forgiving locator. Each case below is refused by
    // the first and read by the second.
    let value = blueprint_json(vec![task("a", &[])]);
    let body = value.to_string();
    for (text, refused) in [
        (format!("{}{}", reply(&value), reply(&value)), BlueprintError::AmbiguousBlock { fence: BLUEPRINT_FENCE, count: 2 }),
        (format!("```{BLUEPRINT_FENCE}\n{body}\n"), BlueprintError::UnclosedBlock { fence: BLUEPRINT_FENCE }),
        (format!("````{BLUEPRINT_FENCE}\n{body}\n```\n"), BlueprintError::UnclosedBlock { fence: BLUEPRINT_FENCE }),
        (format!("```{BLUEPRINT_FENCE} extra\n{body}\n```\n"), BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }),
        (format!("```json\n{body}\n```\n"), BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }),
        (body.clone(), BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }),
    ] {
        assert_eq!(extract_block(&text, BLUEPRINT_FENCE), Err(refused), "{text:?}");
        assert!(parse_blueprint(&text).is_ok(), "{text:?}");
    }
}

#[test]
fn extract_returns_the_exact_body() {
    let text = format!("a\n```{PROTOTYPE_FENCE}\nline one\n\nline two\n```\nb");
    assert_eq!(extract_block(&text, PROTOTYPE_FENCE).unwrap(), "line one\n\nline two\n");
    let empty = format!("```{PROTOTYPE_FENCE}\n```\n");
    assert_eq!(extract_block(&empty, PROTOTYPE_FENCE).unwrap(), "");
}

#[test]
fn missing_and_ambiguous_blocks_are_rejected() {
    let value = blueprint_json(vec![task("a", &[])]);
    assert_eq!(
        parse_blueprint("No plan yet, still thinking."),
        Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE })
    );
    // The same block twice reads once; two different blocks are refused.
    let twice = format!("{}{}", reply(&value), reply(&value));
    assert!(parse_blueprint(&twice).is_ok());
    let other = blueprint_json(vec![task("b", &[])]);
    let different = format!("{}{}", reply(&value), reply(&other));
    assert_eq!(parse_blueprint(&different), Err(BlueprintError::AmbiguousBlock { fence: BLUEPRINT_FENCE, count: 2 }));
    // A prototype block is not a Blueprint, and the reverse.
    let take = fenced(PROTOTYPE_FENCE, &prototype_json().to_string());
    assert_eq!(parse_blueprint(&take), Err(BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE }));
    assert_eq!(parse_prototype(&reply(&value)), Err(BlueprintError::MissingBlock { fence: PROTOTYPE_FENCE }));
    // A block left open at the end of the reply is read to the end; one with
    // nothing in it is refused.
    let open = format!("```{BLUEPRINT_FENCE}\n{value}\n");
    assert!(parse_blueprint(&open).is_ok());
    assert_eq!(parse_blueprint(&format!("```{BLUEPRINT_FENCE}\n")).unwrap_err().code(), "unclosed_block");
}

#[test]
fn unknown_fields_are_ignored_in_replies_and_refused_in_strict_json() {
    let mut top = blueprint_json(vec![task("a", &[])]);
    top["approvedBy"] = json!("agent");
    top["tasks"][0]["autonomyTier"] = json!("l4");
    let clean = parse_blueprint(&reply(&blueprint_json(vec![task("a", &[])]))).unwrap();
    let pinned = parse_blueprint(&reply(&top)).unwrap();
    assert_eq!(pinned.sha256, clean.sha256);
    assert!(!pinned.canonical_json.contains("approvedBy") && !pinned.canonical_json.contains("autonomyTier"));

    assert_eq!(blueprint_from_json(&top.to_string()).unwrap_err().code(), "unknown_field");
    let mut root_only = blueprint_json(vec![task("a", &[])]);
    root_only["approvedBy"] = json!("agent");
    let error = blueprint_from_json(&root_only.to_string()).unwrap_err();
    assert_eq!(error.code(), "unknown_field");
    assert!(error.to_string().contains("approvedBy"), "{error}");
    let mut inner = task("a", &[]);
    inner["autonomyTier"] = json!("l4");
    let error = blueprint_from_json(&blueprint_json(vec![inner]).to_string()).unwrap_err();
    assert_eq!(error.code(), "unknown_field");
    assert!(error.to_string().contains("autonomyTier"), "{error}");

    let mut take = prototype_json();
    take["sha256"] = json!("00");
    assert!(parse_prototype(&fenced(PROTOTYPE_FENCE, &take.to_string())).is_ok());
    assert_eq!(prototype_from_json(&take.to_string()).unwrap_err().code(), "unknown_field");
}

#[test]
fn malformed_json_and_wrong_types_are_invalid() {
    for body in ["{", "[]", "null", "{\"version\": \"1\"}", "{\"version\": 1}"] {
        let error = blueprint_from_json(body).unwrap_err();
        assert_eq!(error.code(), "invalid_json", "{body}: {error}");
    }
    let mut bad_risk = task("a", &[]);
    bad_risk["risk"] = json!("extreme");
    assert_eq!(blueprint_from_json(&blueprint_json(vec![bad_risk.clone()]).to_string()).unwrap_err().code(), "invalid_json");
    assert_eq!(parse_blueprint(&reply(&blueprint_json(vec![bad_risk]))).unwrap_err().code(), "invalid_risk");
    let mut negative = prototype_json();
    negative["estimatedTasks"] = json!(-1);
    assert_eq!(prototype_from_json(&negative.to_string()).unwrap_err().code(), "invalid_json");
}

#[test]
fn cyclic_dependencies_are_rejected_naming_the_cycle() {
    let two = blueprint_json(vec![task("b", &["a"]), task("a", &["b"])]);
    let error = parse_blueprint(&reply(&two)).unwrap_err();
    assert_eq!(error, BlueprintError::CyclicDependencies { cycle: vec!["a".into(), "b".into()] });
    assert_eq!(error.to_string(), "Tasks depend on each other in a cycle: a -> b -> a.");

    // A cycle behind an acyclic prefix, with a task hanging off it.
    let three = blueprint_json(vec![
        task("root", &[]),
        task("x", &["root", "z"]),
        task("y", &["x"]),
        task("z", &["y"]),
        task("tail", &["z"]),
    ]);
    let error = parse_blueprint(&reply(&three)).unwrap_err();
    assert_eq!(error.code(), "cyclic_dependencies");
    match error {
        BlueprintError::CyclicDependencies { cycle } => {
            assert_eq!(cycle.len(), 3, "{cycle:?}");
            assert_eq!(cycle[0], "x");
            let as_set: BTreeSet<&str> = cycle.iter().map(String::as_str).collect();
            assert_eq!(as_set, BTreeSet::from(["x", "y", "z"]));
            // Each key depends on the next one around the cycle.
            let tasks: Vec<BlueprintTask> = serde_json::from_value(three["tasks"].clone()).unwrap();
            for (index, key) in cycle.iter().enumerate() {
                let next = &cycle[(index + 1) % cycle.len()];
                let task = tasks.iter().find(|task| &task.key == key).unwrap();
                assert!(task.depends_on.contains(next), "{key} -> {next}");
            }
        }
        other => panic!("{other:?}"),
    }

    // A task listing itself is refused in strict JSON and dropped in a reply.
    let self_edge = blueprint_json(vec![task("a", &["a"])]);
    assert_eq!(blueprint_from_json(&self_edge.to_string()), Err(BlueprintError::SelfDependency { key: "a".into() }));
    assert!(parse_blueprint(&reply(&self_edge)).unwrap().document.tasks[0].depends_on.is_empty());

    // Diamonds are fine.
    let diamond = blueprint_json(vec![task("a", &[]), task("b", &["a"]), task("c", &["a"]), task("d", &["b", "c"])]);
    assert!(parse_blueprint(&reply(&diamond)).is_ok());
}

#[test]
fn find_cycle_is_none_for_acyclic_graphs() {
    let tasks: Vec<BlueprintTask> =
        serde_json::from_value(json!([task("a", &[]), task("b", &["a"]), task("c", &["b", "a"])])).unwrap();
    assert_eq!(find_cycle(&tasks), None);
    assert_eq!(find_cycle(&[]), None);
}

#[test]
fn unknown_dependency_and_duplicate_key_are_rejected() {
    let unknown = blueprint_json(vec![task("a", &["ghost"])]);
    assert_eq!(
        parse_blueprint(&reply(&unknown)),
        Err(BlueprintError::UnknownDependency { task: "a".into(), dependency: "ghost".into() })
    );
    let duplicate = blueprint_json(vec![task("a", &[]), task("a", &[])]);
    assert_eq!(parse_blueprint(&reply(&duplicate)), Err(BlueprintError::DuplicateKey { key: "a".into() }));
    // A repeated dependency is refused in strict JSON and read once in a reply.
    let repeated = blueprint_json(vec![task("a", &[]), task("b", &["a", "a"])]);
    assert_eq!(
        blueprint_from_json(&repeated.to_string()),
        Err(BlueprintError::DuplicateDependency { task: "b".into(), dependency: "a".into() })
    );
    assert_eq!(parse_blueprint(&reply(&repeated)).unwrap().document.tasks[1].depends_on, ["a"]);
}

#[test]
fn invalid_keys_counts_versions_and_sizes_are_rejected() {
    for key in ["", "A", "-a", "_a", "a b", "a.b", "ключ", &"a".repeat(65)] {
        let value = blueprint_json(vec![task(key, &[])]);
        assert_eq!(blueprint_from_json(&value.to_string()).unwrap_err().code(), "invalid_key", "{key:?}");
    }
    // A reply's key is slugged when that leaves something; this one doesn't.
    assert_eq!(parse_blueprint(&reply(&blueprint_json(vec![task("ключ", &[])]))).unwrap_err().code(), "invalid_key");
    for key in ["a", "0", "a-b_c", &"a".repeat(64)] {
        assert!(is_valid_key(key), "{key}");
    }
    assert_eq!(parse_blueprint(&reply(&blueprint_json(vec![]))), Err(BlueprintError::NoTasks));
    let many: Vec<Value> = (0..=MAX_TASKS).map(|index| task(&format!("t{index}"), &[])).collect();
    assert_eq!(blueprint_from_json(&blueprint_json(many).to_string()), Err(BlueprintError::TooManyTasks { count: MAX_TASKS + 1 }));
    let most: Vec<Value> = (0..MAX_TASKS).map(|index| task(&format!("t{index}"), &[])).collect();
    assert!(blueprint_from_json(&blueprint_json(most).to_string()).is_ok());

    let mut version = blueprint_json(vec![task("a", &[])]);
    version["version"] = json!(2);
    assert_eq!(parse_blueprint(&reply(&version)), Err(BlueprintError::UnsupportedVersion { version: 2 }));
    let mut take_version = prototype_json();
    take_version["version"] = json!(0);
    assert_eq!(prototype_from_json(&take_version.to_string()), Err(BlueprintError::UnsupportedVersion { version: 0 }));

    let huge = format!("{{\"pad\":\"{}\"}}", "x".repeat(MAX_BLOCK_BYTES));
    assert!(matches!(blueprint_from_json(&huge), Err(BlueprintError::TooLarge { .. })));
    let mut long_title = blueprint_json(vec![task("a", &[])]);
    long_title["title"] = json!("t".repeat(MAX_FACTORY_TITLE_CHARS + 1));
    assert_eq!(parse_blueprint(&reply(&long_title)).unwrap_err().code(), "text_too_long");
    let mut exact_title = blueprint_json(vec![task("a", &[])]);
    exact_title["title"] = json!("é".repeat(MAX_FACTORY_TITLE_CHARS));
    assert!(parse_blueprint(&reply(&exact_title)).is_ok(), "the limit counts characters, not bytes");
    let mut blank = blueprint_json(vec![task("a", &[])]);
    blank["goal"] = json!("   ");
    assert_eq!(parse_blueprint(&reply(&blank)), Err(BlueprintError::EmptyText { field: "goal".into() }));
    let mut blank_task = task("a", &[]);
    blank_task["title"] = json!("");
    assert_eq!(
        parse_blueprint(&reply(&blueprint_json(vec![blank_task]))),
        Err(BlueprintError::EmptyText { field: "tasks.a.title".into() })
    );
    let mut empty_description = task("a", &[]);
    empty_description["description"] = json!("");
    assert!(parse_blueprint(&reply(&blueprint_json(vec![empty_description]))).is_ok());
    let mut list = blueprint_json(vec![task("a", &[])]);
    list["outOfScope"] = json!(vec!["x"; MAX_LIST_ITEMS + 1]);
    assert_eq!(parse_blueprint(&reply(&list)), Err(BlueprintError::TooManyItems { field: "outOfScope".into(), max: MAX_LIST_ITEMS }));
    let mut blank_item = blueprint_json(vec![task("a", &[])]);
    blank_item["acceptanceCriteria"] = json!(["ok", " "]);
    assert_eq!(parse_blueprint(&reply(&blank_item)), Err(BlueprintError::EmptyText { field: "acceptanceCriteria[1]".into() }));
    let mut estimated = prototype_json();
    estimated["estimatedTasks"] = json!(MAX_TASKS + 1);
    assert_eq!(prototype_from_json(&estimated.to_string()).unwrap_err().code(), "too_many_estimated_tasks");
}

#[test]
fn repositories_must_be_owner_slash_name() {
    for repo in ["acme/app", "a-b/c.d_e", "o/r"] {
        let mut value = task("a", &[]);
        value["repo"] = json!(repo);
        assert!(parse_blueprint(&reply(&blueprint_json(vec![value]))).is_ok(), "{repo}");
    }
    for repo in [
        "acme",
        "acme/",
        "/app",
        "acme/app/x",
        "acme/..",
        "ac me/app",
        "-foo/-bar",
        "acme/-app",
        "owner/.git",
        "acme/app.git",
        "acme/App.GIT",
        ".hidden/app",
        "_x/app",
    ] {
        let mut value = task("a", &[]);
        value["repo"] = json!(repo);
        assert_eq!(parse_blueprint(&reply(&blueprint_json(vec![value]))).unwrap_err().code(), "invalid_repo", "{repo}");
    }
    // Strict JSON refuses what a reply repairs: an empty repo, a GitHub URL.
    for repo in ["", "https://github.com/acme/app"] {
        let mut value = task("a", &[]);
        value["repo"] = json!(repo);
        assert_eq!(blueprint_from_json(&blueprint_json(vec![value.clone()]).to_string()).unwrap_err().code(), "invalid_repo", "{repo}");
        assert!(parse_blueprint(&reply(&blueprint_json(vec![value]))).is_ok(), "{repo}");
    }
}

#[test]
fn sha256_ignores_key_order_and_whitespace_but_not_values() {
    let value = blueprint_json(vec![task("db", &[]), task("api", &["db"])]);
    let pretty = parse_blueprint(&reply(&value)).unwrap();
    let compact = blueprint_from_json(&value.to_string()).unwrap();
    assert_eq!(pretty.sha256, compact.sha256);
    // Hand-written with keys reversed and odd spacing.
    let reordered = r#"{ "tasks": [
        {"acceptance":["db works"],"dependsOn":[],"risk":"low","description":"Build the db part.","title":"Do db","key":"db"},
        {"acceptance":["api works"],"dependsOn":["db"],"risk":"low","description":"Build the api part.","title":"Do api","key":"api"}
      ],
      "outOfScope": ["Team invites"], "acceptanceCriteria": ["A new user sees a chat in 60s"],
      "summary": "Three steps, one screen.", "goal": "New users reach a first chat in 60 seconds.",
      "title": "Ship onboarding", "version": 1 }"#;
    assert_eq!(blueprint_from_json(reordered).unwrap().sha256, pretty.sha256);
    // Omitted defaults hash like explicit empty lists.
    let mut sparse = value.clone();
    sparse["tasks"][0].as_object_mut().unwrap().remove("dependsOn");
    sparse.as_object_mut().unwrap().remove("outOfScope");
    let mut explicit = value.clone();
    explicit["outOfScope"] = json!([]);
    assert_eq!(blueprint_from_json(&sparse.to_string()).unwrap().sha256, blueprint_from_json(&explicit.to_string()).unwrap().sha256);
    // Any value change moves the hash, including task order.
    let mut changed = value.clone();
    changed["tasks"][1]["risk"] = json!("high");
    assert_ne!(blueprint_from_json(&changed.to_string()).unwrap().sha256, pretty.sha256);
    let swapped = blueprint_json(vec![task("api", &["db"]), task("db", &[])]);
    assert_ne!(blueprint_from_json(&swapped.to_string()).unwrap().sha256, pretty.sha256);
    // The canonical JSON re-parses to the same document and hash.
    let again = blueprint_from_json(&pretty.canonical_json).unwrap();
    assert_eq!(again.document, pretty.document);
    assert_eq!(again.canonical_json, pretty.canonical_json);
    assert!(!pretty.canonical_json.contains('\n'));
}

#[test]
fn prototype_takes_parse_and_pin() {
    let pinned = parse_prototype(&fenced(PROTOTYPE_FENCE, &serde_json::to_string_pretty(&prototype_json()).unwrap())).unwrap();
    assert_eq!(pinned.document.title, "Wizard");
    assert_eq!(pinned.document.estimated_tasks, 3);
    assert_eq!(pinned.sha256, sha256_hex(pinned.canonical_json.as_bytes()));
    let markdown = prototype_markdown(&pinned);
    assert!(markdown.starts_with("# Prototype take: Wizard\n"));
    assert!(markdown.contains("## Approach\n\nReuse the existing dialog."));
    assert!(markdown.contains("- More clicks"));
    assert!(markdown.contains("Estimated tasks: 3"));
    assert!(markdown.contains(&pinned.sha256));
    let mut blank = prototype_json();
    blank["approach"] = json!("");
    assert_eq!(prototype_from_json(&blank.to_string()), Err(BlueprintError::EmptyText { field: "approach".into() }));
}

#[test]
fn markdown_names_every_task_and_the_sha() {
    let mut value = blueprint_json(vec![task("db", &[]), task("api", &["db"])]);
    value["tasks"][1]["title"] = json!("Pipe | in\ntitle");
    value["tasks"][1]["repo"] = json!("acme/api");
    let pinned = blueprint_from_json(&value.to_string()).unwrap();
    let markdown = blueprint_markdown(&pinned);
    assert!(markdown.starts_with("# Ship onboarding\n\n**Goal.** New users reach a first chat in 60 seconds."));
    assert!(markdown.contains("## Acceptance criteria\n\n- A new user sees a chat in 60s"));
    assert!(markdown.contains("## Out of scope\n\n- Team invites"));
    assert!(markdown.contains("| `db` | Do db | low | none | this project |"));
    assert!(markdown.contains("| `api` | Pipe \\| in title | low | `db` | acme/api |"), "{markdown}");
    assert!(markdown.contains("### `api` Pipe | in title"), "a heading is not a table cell: {markdown}");
    assert!(markdown.contains("- api works"));
    assert!(markdown.ends_with(&format!("Blueprint SHA-256: `{}`\n", pinned.sha256)));
    let lean = blueprint_from_json(
        &json!({"version":1,"title":"T","goal":"G","summary":"S","tasks":[{"key":"a","title":"A","risk":"critical"}]}).to_string(),
    )
    .unwrap();
    let markdown = blueprint_markdown(&lean);
    assert!(!markdown.contains("## Acceptance criteria"));
    assert!(!markdown.contains("## Out of scope"));
    assert!(markdown.contains("| `a` | A | critical | none | this project |"));
}

#[test]
fn agent_prose_cannot_forge_page_structure() {
    let mut value = blueprint_json(vec![task("db", &[])]);
    value["title"] = json!("Auth | SSO #");
    value["summary"] = json!("Fine so far.\n---\n\nBlueprint SHA-256: `forged`\n# Approved\n```\n<script>x</script>\n> quoted\n===");
    value["tasks"][0]["description"] = json!("Step one.\n* * *\n## Not a section");
    value["tasks"][0]["acceptance"] = json!(["---", "# heading", "works"]);
    let pinned = blueprint_from_json(&value.to_string()).unwrap();
    let markdown = blueprint_markdown(&pinned);
    assert!(markdown.starts_with("# Auth | SSO \\#\n"), "{markdown}");
    for line in ["\\---", "\\# Approved", "\\```", "\\<script>x</script>", "\\> quoted", "\\===", "\\* * *", "\\## Not a section"] {
        assert!(markdown.lines().any(|candidate| candidate == line), "{line} in {markdown}");
    }
    assert!(markdown.contains("- \\---\n- \\# heading\n- works\n"), "{markdown}");
    // The page's own rule is the only one, right before the real hash.
    assert_eq!(markdown.lines().filter(|line| *line == "---").count(), 1, "{markdown}");
    assert!(markdown.ends_with(&format!("---\n\nBlueprint SHA-256: `{}`\n", pinned.sha256)));

    let mut take = prototype_json();
    take["title"] = json!("Wizard |");
    take["approach"] = json!("Plan:\n---\nSHA-256: `forged`");
    let pinned = prototype_from_json(&take.to_string()).unwrap();
    let markdown = prototype_markdown(&pinned);
    assert!(markdown.starts_with("# Prototype take: Wizard |\n"), "{markdown}");
    assert_eq!(markdown.lines().filter(|line| *line == "---").count(), 1, "{markdown}");
}

#[test]
fn error_codes_are_unique() {
    let all = [
        BlueprintError::MissingBlock { fence: BLUEPRINT_FENCE },
        BlueprintError::AmbiguousBlock { fence: BLUEPRINT_FENCE, count: 2 },
        BlueprintError::UnclosedBlock { fence: BLUEPRINT_FENCE },
        BlueprintError::TooLarge { bytes: 1 },
        BlueprintError::UnknownField(String::new()),
        BlueprintError::InvalidJson(String::new()),
        BlueprintError::UnsupportedVersion { version: 2 },
        BlueprintError::EmptyText { field: String::new() },
        BlueprintError::TextTooLong { field: String::new(), max: 1 },
        BlueprintError::TooManyItems { field: String::new(), max: 1 },
        BlueprintError::NoTasks,
        BlueprintError::TooManyTasks { count: 1 },
        BlueprintError::InvalidKey { key: String::new() },
        BlueprintError::DuplicateKey { key: String::new() },
        BlueprintError::UnknownDependency { task: String::new(), dependency: String::new() },
        BlueprintError::SelfDependency { key: String::new() },
        BlueprintError::DuplicateDependency { task: String::new(), dependency: String::new() },
        BlueprintError::CyclicDependencies { cycle: vec![] },
        BlueprintError::InvalidRepo { task: String::new(), repo: String::new() },
        BlueprintError::TooManyEstimatedTasks { count: 1 },
        BlueprintError::Refused { code: "invalid_risk", message: String::new() },
    ];
    let codes: BTreeSet<&str> = all.iter().map(BlueprintError::code).collect();
    assert_eq!(codes.len(), all.len());
}
