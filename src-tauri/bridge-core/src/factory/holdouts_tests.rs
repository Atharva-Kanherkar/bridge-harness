use std::collections::BTreeMap;

use super::*;

fn spec(files: &[(&str, &str)]) -> HoldoutSpec {
    HoldoutSpec {
        symptom: "Signing up twice with one email should show an error.".into(),
        files: files.iter().map(|(path, body)| ((*path).to_owned(), (*body).to_owned())).collect::<BTreeMap<_, _>>(),
        timeout_seconds: 60,
    }
}

fn argv(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

#[test]
fn a_spec_with_an_unknown_field_is_refused() {
    let error = parse_spec(r#"{"symptom":"s","files":{},"timeoutSeconds":5,"hint":"x"}"#).unwrap_err();
    assert!(error.contains("hint"), "{error}");
    assert!(parse_spec(r#"{"symptom":"s","files":{},"timeoutSeconds":5}"#).is_ok());
}

#[test]
fn paths_must_stay_inside_the_holdout() {
    for path in ["../escape.sh", "/etc/passwd", "a/../../b", ""] {
        let error = validate("dup-email", &spec(&[(path, "true")]), &argv(&["sh", "check.sh"])).unwrap_err();
        assert!(error.contains("relative path"), "{path}: {error}");
    }
    validate("dup-email", &spec(&[("checks/dup.sh", "true")]), &argv(&["sh", "checks/dup.sh"])).unwrap();
}

#[test]
fn limits_on_name_command_size_and_timeout() {
    let ok = spec(&[("a.sh", "true")]);
    assert!(validate("", &ok, &argv(&["sh"])).is_err());
    assert!(validate("x", &ok, &[]).is_err());
    assert!(validate("x", &ok, &argv(&["sh", "a\0b"])).is_err());
    let big = spec(&[("a.sh", &"x".repeat(MAX_HOLDOUT_BYTES))]);
    assert!(validate("x", &big, &argv(&["sh"])).unwrap_err().contains("64 KiB"));
    let mut slow = ok.clone();
    slow.timeout_seconds = MAX_HOLDOUT_TIMEOUT_SECONDS + 1;
    assert!(validate("x", &slow, &argv(&["sh"])).is_err());
    slow.timeout_seconds = 0;
    assert!(validate("x", &slow, &argv(&["sh"])).is_err());
}

#[test]
fn a_symptom_that_quotes_the_scenario_is_refused() {
    let mut quoting = spec(&[("dup.sh", "curl -s localhost:3000/signup -d email=a@b.c")]);
    quoting.symptom = "Fails: curl -s localhost:3000/signup -d email=a@b.c".into();
    let error = validate("dup-email", &quoting, &argv(&["sh", "dup.sh"])).unwrap_err();
    assert!(error.contains("quotes"), "{error}");
}

#[test]
fn the_sanitizer_drops_lines_holding_files_command_or_name() {
    let holdout = Holdout {
        id: "h1".into(),
        name: "duplicate-email-signup".into(),
        spec: spec(&[("checks/dup_email.sh", "#!/bin/sh\nset -e\ncurl -sf localhost:3000/signup --data email=dup@example.com\nexit 1\n")]),
        runner_cmd: argv(&["sh", "checks/dup_email.sh"]),
    };
    let sanitizer = Sanitizer::new(&[holdout]);
    let text = "Build passed.\n\
                + curl -sf localhost:3000/signup --data email=dup@example.com\n\
                running sh checks/dup_email.sh\n\
                holdout DUPLICATE-EMAIL-SIGNUP failed\n\
                set -e\n\
                Signing up twice with one email should show an error.";
    let (clean, dropped) = sanitizer.clean(text);
    assert_eq!(dropped, 3, "{clean}");
    assert_eq!(clean, "Build passed.\nset -e\nSigning up twice with one email should show an error.");
    assert!(!sanitizer.leaks(&clean));
}

#[test]
fn the_digest_changes_with_the_scenario_and_not_with_key_order() {
    let one = Holdout { id: "h".into(), name: "n".into(), spec: spec(&[("a", "1"), ("b", "2")]), runner_cmd: argv(&["sh", "a"]) };
    let same = Holdout { id: "other".into(), name: "n".into(), spec: spec(&[("b", "2"), ("a", "1")]), runner_cmd: argv(&["sh", "a"]) };
    let changed = Holdout { spec: spec(&[("a", "1"), ("b", "3")]), ..one.clone() };
    assert_eq!(one.digest().unwrap(), same.digest().unwrap());
    assert_ne!(one.digest().unwrap(), changed.digest().unwrap());
}
