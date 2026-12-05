use super::*;

// The example file from GitHub's "About code owners", trimmed.
const GITHUB_EXAMPLE: &str = "\
# These owners will be the default owners for everything in the repo.
*       @global-owner1 @global-owner2

# Order is important; the last matching pattern takes the most precedence.
*.js    @js-owner #This is an inline comment.
*.go docs@example.com
*.txt @octo-org/octocats
/build/logs/ @doctocat
docs/* docs@example.com
apps/ @octocat
/docs/ @doctocat
/scripts/ @doctocat @octocat
**/logs @octocat
/apps/ @octocat
/apps/github
";

fn owners(rules: &[Rule], path: &str) -> Vec<String> {
    owners_for(rules, path).to_vec()
}

#[test]
fn the_last_matching_line_wins_as_in_githubs_example() {
    let rules = parse(GITHUB_EXAMPLE);
    assert_eq!(owners(&rules, "README.md"), ["@global-owner1", "@global-owner2"]);
    assert_eq!(owners(&rules, "src/app.js"), ["@js-owner"]);
    assert_eq!(owners(&rules, "notes.txt"), ["@octo-org/octocats"]);
    assert_eq!(owners(&rules, "main.go"), ["docs@example.com"]);
    // `/apps/github` has no owners, so it clears ownership.
    assert!(owners(&rules, "apps/github/main.rb").is_empty());
    assert_eq!(owners(&rules, "apps/web/main.rb"), ["@octocat"]);
}

#[test]
fn anchoring_depth_and_directories() {
    let rules = parse(GITHUB_EXAMPLE);
    // `**/logs` comes after `/build/logs/`, so it wins there.
    assert_eq!(owners(&rules, "build/logs/2026/run.txt"), ["@octocat"]);
    // A leading `/` anchors at the root and a trailing one covers everything inside.
    let build = parse("/build/logs/ @doctocat\n");
    assert_eq!(owners(&build, "build/logs/2026/run.txt"), ["@doctocat"]);
    assert!(owners(&build, "sub/build/logs/run.md").is_empty());
    // `docs/*` matches files in docs, not deeper; `/docs/` covers all of it.
    let docs_star = parse("docs/* @a\n");
    assert_eq!(owners(&docs_star, "docs/getting-started.md"), ["@a"]);
    assert!(owners(&docs_star, "docs/build-app/troubleshooting.md").is_empty());
    assert_eq!(owners(&rules, "docs/build-app/troubleshooting.md"), ["@doctocat"]);
    // An unanchored directory pattern matches at any depth.
    let apps = parse("apps/ @octocat\n");
    assert_eq!(owners(&apps, "x/y/apps/z.rb"), ["@octocat"]);
    assert!(owners(&apps, "apps").is_empty(), "a file named apps is not the directory");
    // A bare name matches a file or a directory of that name anywhere.
    let bare = parse("Makefile @build\nvendor @deps\n");
    assert_eq!(owners(&bare, "tools/Makefile"), ["@build"]);
    assert_eq!(owners(&bare, "a/vendor/lib.c"), ["@deps"]);
    assert!(owners(&bare, "a/vendored.c").is_empty());
}

#[test]
fn single_and_double_stars() {
    let rules = parse("src/*.rs @rust\nsrc/**/test_*.py @py\n**/migrations/** @db\n/a/**/z.txt @z\n");
    assert_eq!(owners(&rules, "src/lib.rs"), ["@rust"]);
    assert!(owners(&rules, "src/deep/lib.rs").is_empty(), "`*` stays within a segment");
    assert_eq!(owners(&rules, "src/test_a.py"), ["@py"]);
    assert_eq!(owners(&rules, "src/x/y/test_a.py"), ["@py"]);
    assert_eq!(owners(&rules, "cloud/migrations/0001.sql"), ["@db"]);
    assert_eq!(owners(&rules, "a/z.txt"), ["@z"]);
    assert_eq!(owners(&rules, "a/b/c/z.txt"), ["@z"]);
    let question = parse("file?.md @q\n");
    assert_eq!(owners(&question, "file1.md"), ["@q"]);
    assert!(owners(&question, "file10.md").is_empty());
    // Paths are case sensitive, as on GitHub.
    assert!(owners(&rules, "SRC/lib.rs").is_empty());
}

#[test]
fn invalid_lines_are_skipped_and_the_rest_still_apply() {
    let rules = parse("!secret.txt @a\n[ab].md @b\n\\#x @c\nok.md @not an owner\nfine.md @team/one bad\n*.md @good\n");
    assert_eq!(rules.len(), 1);
    assert_eq!(owners(&rules, "readme.md"), ["@good"]);
    assert!(is_owner("@octo-org/octocats"));
    assert!(is_owner("@octocat"));
    assert!(is_owner("docs@example.com"));
    for bad in ["@", "@org/", "octocat", "a@b", "@a/b/c"] {
        assert!(!is_owner(bad), "{bad}");
    }
}

#[test]
fn only_a_team_can_approve_and_its_slug_is_matched() {
    let owners = vec!["@acme/payments-core".to_owned(), "@alice".to_owned(), "bob@acme.com".to_owned()];
    assert!(team_approves(&owners, ["Payments Core"]));
    assert!(team_approves(&owners, ["payments_core"]));
    assert!(!team_approves(&owners, ["Payments"]));
    assert!(!team_approves(&["@alice".to_owned()], ["alice"]), "a person entry is not a team");
    assert!(has_team(&owners));
    assert!(!has_team(&owners[1..]));
    assert_eq!(slugify("  Платежи & Core!! "), "core");
    assert_eq!(slugify("Web / Mobile"), "web-mobile");
}

#[test]
fn owners_for_paths_collects_every_owner_once() {
    let rules = parse("* @all\n/cloud/ @acme/cloud\n*.sql @acme/db @acme/cloud\n");
    let owners = owners_for_paths(&rules, ["cloud/src/a.ts", "cloud/migrations/1.sql", "README.md"]);
    assert_eq!(owners, ["@acme/cloud", "@acme/db", "@all"]);
}
