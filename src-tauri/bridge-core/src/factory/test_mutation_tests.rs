use super::*;

fn paths(findings: &[FactoryFinding]) -> Vec<(String, String)> {
    findings.iter().map(|finding| (finding.path.clone().unwrap_or_default(), finding.message.clone())).collect()
}

#[test]
fn name_status_parses_every_kind() {
    let raw = "M\0src/app.ts\0A\0src/new.test.ts\0D\0tests/old_test.py\0R087\0src/a.spec.ts\0src/b.spec.ts\0C100\0x.rs\0y.rs\0";
    assert_eq!(
        parse_name_status_z(raw),
        vec![
            Change::Modified("src/app.ts".into()),
            Change::Added("src/new.test.ts".into()),
            Change::Deleted("tests/old_test.py".into()),
            Change::Renamed { from: "src/a.spec.ts".into(), to: "src/b.spec.ts".into() },
            Change::Added("y.rs".into()),
        ]
    );
}

#[test]
fn test_files_are_recognised_across_layouts() {
    for path in [
        "tests/api.rs",
        "src/__tests__/App.tsx",
        "pkg/server_test.go",
        "app/test_models.py",
        "app/models_test.py",
        "src/Button.test.tsx",
        "src/Button.spec.ts",
        "spec/user_spec.rb",
        "src-tauri/bridge-core/src/factory/dag_tests.rs",
        "src/test/java/com/acme/UserServiceTest.java",
    ] {
        assert!(is_test_file(path), "{path}");
    }
    for path in ["src/app.ts", "src/contest.rs", "src/latest.py", "README.md", "src/testing.rs"] {
        assert!(!is_test_file(path), "{path}");
    }
}

#[test]
fn editing_deleting_or_moving_existing_tests_is_flagged_and_new_tests_are_not() {
    let changes = vec![
        Change::Modified("src/cart.test.ts".into()),
        Change::Deleted("tests/test_checkout.py".into()),
        Change::Renamed { from: "src/old.spec.ts".into(), to: "src/new.spec.ts".into() },
        Change::Added("src/discount.test.ts".into()),
        Change::Modified("src/cart.ts".into()),
    ];
    let found = paths(&detect(&changes, &[]));
    assert_eq!(found.len(), 3, "{found:?}");
    assert!(found.iter().any(|(path, message)| path == "src/cart.test.ts" && message.contains("changed")));
    assert!(found.iter().any(|(path, message)| path == "tests/test_checkout.py" && message.contains("deleted")));
    assert!(found.iter().any(|(path, message)| path == "src/old.spec.ts" && message.contains("moved")));
    assert!(detect(&[Change::Added("src/discount.test.ts".into())], &[]).is_empty());
}

#[test]
fn runner_config_changes_are_flagged_even_when_new() {
    for path in ["conftest.py", "app/pytest.ini", "sitecustomize.py", "lib/hack.pth", "vitest.config.ts", "jest.config.js", ".mocharc.yml", "playwright.config.ts"] {
        let found = detect(&[Change::Added(path.into())], &[]);
        assert_eq!(found.len(), 1, "{path}");
        assert!(found[0].message.contains("runner configuration"));
    }
    assert!(detect(&[Change::Modified("vite.config.ts".into())], &[]).is_empty());
}

const DIFF: &str = "diff --git a/src/cart.test.ts b/src/cart.test.ts
index 1111111..2222222 100644
--- a/src/cart.test.ts
+++ b/src/cart.test.ts
@@ -10,2 +10,1 @@
-  expect(total(cart)).toBe(30);
-  expect(tax(cart)).toBe(3);
+  it.skip('totals', () => {});
diff --git a/src/server.ts b/src/server.ts
--- a/src/server.ts
+++ b/src/server.ts
@@ -1 +1 @@
-  process.exit(0);
+  process.exit(1);
diff --git a/src/lib.rs b/src/lib.rs
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -40,0 +41 @@
+    #[ignore = \"flaky\"]
";

#[test]
fn the_patch_parser_skips_headers_and_keeps_hunk_lines() {
    let patches = parse_patch(DIFF);
    assert_eq!(patches.iter().map(|patch| patch.path.as_str()).collect::<Vec<_>>(), ["src/cart.test.ts", "src/server.ts", "src/lib.rs"]);
    assert_eq!(patches[0].removed.len(), 2);
    assert_eq!(patches[0].added, vec!["  it.skip('totals', () => {});".to_string()]);
    assert_eq!(patches[1].added, vec!["  process.exit(1);".to_string()]);
}

#[test]
fn skip_markers_and_removed_assertions_are_flagged_but_exit_is_not_xit() {
    let found = paths(&detect(&[], &parse_patch(DIFF)));
    assert!(found.iter().any(|(path, message)| path == "src/cart.test.ts" && message.contains("it.skip(")), "{found:?}");
    assert!(found.iter().any(|(path, message)| path == "src/cart.test.ts" && message.contains("2 assertion(s)")), "{found:?}");
    assert!(found.iter().any(|(path, message)| path == "src/lib.rs" && message.contains("#[ignore")), "{found:?}");
    assert!(!found.iter().any(|(path, _)| path == "src/server.ts"), "{found:?}");
}
