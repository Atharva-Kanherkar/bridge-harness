use super::*;

#[test]
fn validate_takes_what_the_cloud_takes() {
    let ok = validate("  Lint first ", "Run the linter\nbefore tests.", None, &["src/**".into()], Some("  ")).unwrap();
    assert_eq!(
        ok,
        Proposal { title: "Lint first".into(), text: "Run the linter\nbefore tests.".into(), rule_kind: "code_prefer".into(), path_globs: vec!["src/**".into()], reason: None }
    );
    assert_eq!(validate("T", "x", Some("review_avoid"), &[], Some("why")).unwrap().reason.as_deref(), Some("why"));
    assert_eq!(validate(&"t".repeat(MAX_TITLE), &"x".repeat(MAX_TEXT), None, &[], None).map(|proposal| proposal.title.len()), Ok(MAX_TITLE));
}

#[test]
fn validate_refuses_what_the_cloud_refuses() {
    let globs: Vec<String> = (0..=MAX_GLOBS).map(|index| format!("p{index}/**")).collect();
    for (title, text, kind, globs, reason) in [
        ("", "x", None, &[][..], None),
        ("T", "  ", None, &[][..], None),
        ("Two\nlines", "x", None, &[][..], None),
        ("T", "bell\u{7}", None, &[][..], None),
        ("T", "x", Some("skill"), &[][..], None),
        ("T", "x", None, &globs[..], None),
        ("T", "x", None, &[][..], Some("del\u{7f}")),
        (&"t".repeat(MAX_TITLE + 1) as &str, "x", None, &[][..], None),
        ("T", &"x".repeat(MAX_TEXT + 1) as &str, None, &[][..], None),
        ("T", "x", None, &[][..], Some(&"r".repeat(MAX_REASON + 1) as &str)),
    ] {
        assert!(validate(title, text, kind, globs, reason).is_err(), "{title:?} {text:?} {kind:?} {reason:?}");
    }
    let secret = validate("T", "token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB", None, &[], None).unwrap_err();
    assert!(secret.contains("credentials"), "{secret}");
}

#[test]
fn the_tool_is_closed_and_says_it_only_drafts() {
    let definition = definition();
    assert_eq!(definition["name"], PROPOSE_TOOL);
    assert_eq!(definition["inputSchema"]["additionalProperties"], false);
    assert_eq!(definition["inputSchema"]["required"], json!(["title", "text"]));
    assert_eq!(definition["annotations"]["readOnlyHint"], false);
    assert!(definition["description"].as_str().unwrap().contains("nothing is sent until the person presses Send"));
}
