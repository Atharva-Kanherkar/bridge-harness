use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use super::*;
use crate::factory::test_git::{git, seed_repo};

const TOKEN: &str = "gho_notARealToken0123456789abcdefABCDEF";

/// A fake pull request API: records what it is asked and answers from a
/// script.
#[derive(Default)]
struct FakePulls {
    created: Mutex<Vec<(String, String, String, String)>>,
    tokens: Mutex<Vec<String>>,
    already_open: bool,
    open: Option<PullRef>,
    fail_with: Option<String>,
}

impl GithubPulls for FakePulls {
    fn create(&self, slug: &RepoSlug, token: &str, pull: &NewPull<'_>) -> Result<Created, DeliveryError> {
        assert_eq!(slug.to_string(), "acme/app");
        self.tokens.lock().unwrap().push(token.to_string());
        self.created.lock().unwrap().push((pull.title.into(), pull.body.into(), pull.head.into(), pull.base.into()));
        if let Some(message) = &self.fail_with {
            return Err(DeliveryError::Api { status: 403, message: message.clone() });
        }
        if self.already_open {
            return Ok(Created::AlreadyOpen);
        }
        Ok(Created::Opened(PullRef { number: 7, url: "https://github.com/acme/app/pull/7".into() }))
    }

    fn find_open(&self, _slug: &RepoSlug, _token: &str, branch: &str) -> Result<Option<PullRef>, DeliveryError> {
        assert_eq!(branch, "factory/t1");
        Ok(self.open.clone())
    }
}

struct Repos {
    _dir: tempfile::TempDir,
    home: PathBuf,
    /// The pretend GitHub repository.
    remote: PathBuf,
    /// The local repository a sandbox exported into.
    local: PathBuf,
    exported: ExportedBranch,
}

fn rev(dir: &Path, home: &Path, refname: &str) -> Option<String> {
    let out = git(dir, home, &["rev-parse", "--verify", "--quiet", refname]);
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn ok(dir: &Path, home: &Path, args: &[&str]) {
    let out = git(dir, home, args);
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A local clone with one exported commit on `factory/t1`, plus the extra
/// branch and tag a VM might have left behind.
fn repos() -> Repos {
    let dir = tempfile::tempdir().unwrap();
    let (_, home, remote) = seed_repo(dir.path());
    let local = dir.path().join("local");
    ok(dir.path(), &home, &["clone", "-q", remote.to_str().unwrap(), local.to_str().unwrap()]);
    let base = rev(&local, &home, "HEAD").unwrap();
    ok(&local, &home, &["checkout", "-q", "-b", "factory/t1"]);
    std::fs::write(local.join("fix.txt"), "fixed\n").unwrap();
    ok(&local, &home, &["add", "fix.txt"]);
    ok(&local, &home, &["commit", "-qm", "fix the thing @everyone closes #1"]);
    let head = rev(&local, &home, "HEAD").unwrap();
    ok(&local, &home, &["branch", "side"]);
    ok(&local, &home, &["tag", "leak-tag"]);
    let exported = ExportedBranch { branch: "factory/t1".into(), head, base, commits: 1 };
    Repos { _dir: dir, home, remote, local, exported }
}

fn draft() -> PullRequestDraft {
    PullRequestDraft { title: "Fix the thing".into(), body: "body".into(), base: "main".into(), allow_workflow_changes: false }
}

fn slug() -> RepoSlug {
    RepoSlug::parse("acme/app").unwrap()
}

fn remote_refs(r: &Repos) -> Vec<String> {
    let out = git(&r.remote, &r.home, &["for-each-ref", "--format=%(refname)"]);
    String::from_utf8_lossy(&out.stdout).lines().map(str::to_string).collect()
}

#[test]
fn only_the_task_branch_lands_at_the_exported_head_and_a_draft_opens() {
    let r = repos();
    let pulls = FakePulls::default();
    let delivered = deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap();
    assert_eq!(delivered, DeliveredPullRequest {
        number: 7,
        url: "https://github.com/acme/app/pull/7".into(),
        branch: "factory/t1".into(),
        head: r.exported.head.clone(),
        created: true,
    });
    assert_eq!(remote_refs(&r), vec!["refs/heads/factory/t1".to_string(), "refs/heads/main".to_string()], "no side branch, no tag");
    assert_eq!(rev(&r.remote, &r.home, "refs/heads/factory/t1").as_deref(), Some(r.exported.head.as_str()));
    assert_eq!(
        *pulls.created.lock().unwrap(),
        vec![("Fix the thing".to_string(), "body".to_string(), "factory/t1".to_string(), "main".to_string())]
    );
    assert_eq!(*pulls.tokens.lock().unwrap(), vec![TOKEN.to_string()]);

    // Delivering again (a retry) is idempotent on the remote.
    deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap();
    assert_eq!(remote_refs(&r).len(), 2);
}

#[test]
fn the_exact_exported_commit_is_pushed_even_if_the_branch_was_rewritten_on_the_remote() {
    let r = repos();
    // Something else already pushed the task branch elsewhere: the exported
    // head replaces it (task branches belong to Factory).
    ok(&r.local, &r.home, &["push", "-q", r.remote.to_str().unwrap(), &format!("{}:refs/heads/factory/t1", r.exported.base)]);
    deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &FakePulls::default()).unwrap();
    assert_eq!(rev(&r.remote, &r.home, "refs/heads/factory/t1").as_deref(), Some(r.exported.head.as_str()));
}

#[test]
fn a_moved_branch_is_refused_before_any_push() {
    let r = repos();
    ok(&r.local, &r.home, &["commit", "-q", "--allow-empty", "-m", "added after export"]);
    let pulls = FakePulls::default();
    let error = deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap_err();
    assert_eq!(error.code(), "branch_moved");
    ok(&r.local, &r.home, &["branch", "-q", "-D", "side"]);
    ok(&r.local, &r.home, &["checkout", "-q", "main"]);
    ok(&r.local, &r.home, &["branch", "-q", "-D", "factory/t1"]);
    assert_eq!(deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap_err().code(), "branch_moved");
    assert_eq!(remote_refs(&r), vec!["refs/heads/main".to_string()]);
    assert!(pulls.created.lock().unwrap().is_empty());
}

#[test]
fn bad_requests_are_refused_without_touching_anything() {
    let r = repos();
    let pulls = FakePulls::default();
    let target = PushTarget::local(&r.remote);
    let refused = |exported: &ExportedBranch, draft: &PullRequestDraft, token: &str| deliver(&r.local, &slug(), exported, draft, token, &target, &pulls).unwrap_err().code();

    let mut none = r.exported.clone();
    none.commits = 0;
    assert_eq!(refused(&none, &draft(), TOKEN), "nothing_to_deliver");
    let mut outside = r.exported.clone();
    outside.branch = "main".into();
    assert_eq!(refused(&outside, &draft(), TOKEN), "invalid_branch");
    for (head, base) in [(r.exported.base.clone(), r.exported.base.clone()), ("HEAD".into(), r.exported.base.clone()), (r.exported.head.to_uppercase(), r.exported.base.clone()), (r.exported.head.clone(), "abc".into())] {
        let mut odd = r.exported.clone();
        odd.head = head;
        odd.base = base;
        assert_eq!(refused(&odd, &draft(), TOKEN), "invalid_commit");
    }
    let long_base = "b".repeat(256);
    for base in ["", "-main", "a..b", "main.lock", "dir/", "factory/t1", "has space", "main~1", long_base.as_str()] {
        let draft = PullRequestDraft { base: base.into(), ..draft() };
        assert_eq!(refused(&r.exported, &draft, TOKEN), "invalid_base", "{base}");
    }
    let long_title = "t".repeat(MAX_TITLE_CHARS + 1);
    for title in ["", "   ", "two\nlines", long_title.as_str()] {
        let draft = PullRequestDraft { title: title.into(), ..draft() };
        assert_eq!(refused(&r.exported, &draft, TOKEN), "invalid_draft", "{title:?}");
    }
    let big = PullRequestDraft { body: "b".repeat(MAX_BODY_BYTES + 1), ..draft() };
    assert_eq!(refused(&r.exported, &big, TOKEN), "invalid_draft");
    for token in ["", "has space", "line\nbreak"] {
        assert_eq!(refused(&r.exported, &draft(), token), "invalid_token");
    }
    // At the limits: accepted.
    let edge = PullRequestDraft { title: "t".repeat(MAX_TITLE_CHARS), body: "b".repeat(MAX_BODY_BYTES), base: "release/2.0_x-y".into(), allow_workflow_changes: false };
    ok(&r.remote, &r.home, &["branch", "release/2.0_x-y", "main"]);
    deliver(&r.local, &slug(), &r.exported, &edge, TOKEN, &target, &pulls).unwrap();
    assert_eq!(pulls.created.lock().unwrap().len(), 1, "only the valid request reached GitHub");
}

#[test]
fn an_open_pull_request_for_the_branch_is_reused() {
    let r = repos();
    let pulls = FakePulls { already_open: true, open: Some(PullRef { number: 3, url: "https://github.com/acme/app/pull/3".into() }), ..FakePulls::default() };
    let delivered = deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap();
    assert_eq!((delivered.number, delivered.created), (3, false));
    let lost = FakePulls { already_open: true, open: None, ..FakePulls::default() };
    assert_eq!(deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &lost).unwrap_err().code(), "github_refused");
}

/// git wrapped by a script that logs its argv and environment names, then
/// runs the real git.
#[cfg(unix)]
#[test]
fn the_token_never_reaches_argv_or_an_error() {
    use std::os::unix::fs::PermissionsExt;
    let r = repos();
    let log = r.home.join("git-calls.log");
    let wrapper = r.home.join("git-wrapper");
    let real = which::which("git").unwrap();
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nprintf 'ARGV %s\\n' \"$*\" >> '{log}'\nprintf 'ENV %s\\n' \"$(env | cut -d= -f1 | sort | tr '\\n' ' ')\" >> '{log}'\nprintf 'HEADER %s\\n' \"$GIT_CONFIG_VALUE_0\" | cut -c1-30 >> '{log}'\nexec '{real}' \"$@\"\n",
            log = log.display(),
            real = real.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
    let _guard = crate::git::test_overrides::install(&r.local, Some(wrapper), None);

    deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &FakePulls::default()).unwrap();
    let calls = std::fs::read_to_string(&log).unwrap();
    assert!(!calls.contains(TOKEN), "{calls}");
    let push = calls.lines().find(|line| line.starts_with("ARGV") && line.contains(" push ")).unwrap();
    for flag in ["credential.helper=", "core.hooksPath=/dev/null", "push.followTags=false", "protocol.allow=never", "protocol.file.allow=always", "--no-verify"] {
        assert!(push.contains(flag), "{flag} in {push}");
    }
    assert!(push.ends_with(&format!("+{}:refs/heads/factory/t1", r.exported.head)), "{push}");
    assert!(calls.contains("HEADER Authorization: Basic "), "{calls}");
    let env_line = calls.lines().find(|line| line.starts_with("ENV")).unwrap();
    for leaked in ["SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN"] {
        assert!(!env_line.contains(leaked), "{leaked} is not passed to git: {env_line}");
    }

    // A failing push and a refusing API both come back scrubbed.
    let gone = PushTarget::local(&r.home.join("no-such-remote.git"));
    let error = deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &gone, &FakePulls::default()).unwrap_err();
    assert_eq!(error.code(), "push_failed");
    assert!(!error.to_string().contains(TOKEN), "{error}");
    let leaky = FakePulls { fail_with: Some(format!("Bad credentials for {TOKEN}")), ..FakePulls::default() };
    let error = deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &leaky).unwrap_err();
    assert_eq!(error.code(), "github_refused");
    assert!(!error.to_string().contains(TOKEN), "{error}");
}

/// The body with every code span removed: what GitHub would render as live
/// markdown.
fn outside_code_spans(body: &str) -> String {
    body.split('`').step_by(2).collect::<Vec<_>>().join("")
}

#[test]
fn the_body_keeps_agent_written_subjects_inert() {
    let r = repos();
    let long = "x".repeat(500);
    let commits = vec![
        ("a".repeat(40), "@everyone closes #1 and fixes acme/app#2".to_string()),
        ("b".repeat(40), "break `out` of the span\nsecond line @admin".to_string()),
        ("c".repeat(40), long),
        ("d".repeat(40), String::new()),
        ("e".repeat(40), "\u{0007}bell and\u{001b}[31mansi".to_string()),
    ];
    let body = pr_body("Fix the @team login bug", "microsandbox:node:22-bookworm", &r.exported, &commits);
    let live = outside_code_spans(&body);
    assert!(!live.contains('@') && !live.to_lowercase().contains("closes") && !live.contains('#'), "live markdown: {live}");
    assert!(!body.contains("second line"), "a subject is one line");
    assert!(!body.chars().any(|c| c.is_control() && c != '\n'), "{body:?}");
    let listed: Vec<&str> = body.lines().filter(|line| line.starts_with("- `")).collect();
    assert_eq!(listed.len(), commits.len());
    for line in &listed {
        assert_eq!(line.matches('`').count(), 4, "one id span and one subject span: {line}");
        assert!(line.chars().count() <= 2 + 14 + 1 + 2 + MAX_SUBJECT_CHARS + 1, "{line}");
    }
    assert!(body.contains("`(empty)`"));

    let many: Vec<(String, String)> = (0..MAX_LISTED_COMMITS + 5).map(|n| (format!("{n:040}"), format!("commit {n}"))).collect();
    let body = pr_body("t", "s", &r.exported, &many);
    assert_eq!(body.lines().filter(|line| line.starts_with("- `")).count(), MAX_LISTED_COMMITS);
    assert!(body.ends_with("- and 5 more\n"));
}

#[test]
fn titles_are_one_clean_line() {
    assert_eq!(pr_title("Fix login\nsecond line"), "Fix login");
    assert_eq!(pr_title("  \n"), "Bridge Factory task");
    assert_eq!(pr_title("bell\u{0007}here"), "bellhere");
    assert_eq!(pr_title(&"t".repeat(400)).chars().count(), MAX_TITLE_CHARS);
}

#[test]
fn commit_subjects_lists_the_exported_range_oldest_first() {
    let r = repos();
    assert_eq!(commit_subjects(&r.local, &r.exported).unwrap(), vec![(r.exported.head.clone(), "fix the thing @everyone closes #1".to_string())]);
}

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: String,
}

fn fake_api(responses: Vec<(u16, &'static str)>) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for (status, body) in responses {
            let Ok(mut request) = server.recv() else { return };
            let mut text = String::new();
            request.as_reader().read_to_string(&mut text).unwrap();
            log.lock().unwrap().push(Seen {
                method: request.method().to_string(),
                url: request.url().to_string(),
                headers: request.headers().iter().map(|h| (h.field.to_string().to_ascii_lowercase(), h.value.to_string())).collect(),
                body: text,
            });
            request.respond(tiny_http::Response::from_string(body).with_status_code(status)).unwrap();
        }
    });
    (base, seen)
}

fn new_pull() -> NewPull<'static> {
    NewPull { title: "Fix", body: "body", head: "factory/t1", base: "main" }
}

#[test]
fn the_rest_client_opens_a_draft_and_falls_back_when_drafts_are_unavailable() {
    let (api, seen) = fake_api(vec![(201, r#"{"number":12,"html_url":"https://github.com/acme/app/pull/12"}"#)]);
    let rest = GithubRest::with_api(api).unwrap();
    assert_eq!(rest.create(&slug(), TOKEN, &new_pull()).unwrap(), Created::Opened(PullRef { number: 12, url: "https://github.com/acme/app/pull/12".into() }));
    let first = seen.lock().unwrap()[0].clone();
    assert_eq!((first.method.as_str(), first.url.as_str()), ("POST", "/repos/acme/app/pulls"));
    assert_eq!(first.headers["authorization"], format!("Bearer {TOKEN}"));
    let sent: Value = serde_json::from_str(&first.body).unwrap();
    assert_eq!(sent, json!({"title": "Fix", "body": "body", "head": "factory/t1", "base": "main", "draft": true, "maintainer_can_modify": false}));

    let (api, seen) = fake_api(vec![
        (422, r#"{"message":"Validation Failed","errors":[{"message":"Draft pull requests are not supported in this repository."}]}"#),
        (201, r#"{"number":13,"html_url":"https://github.com/acme/app/pull/13"}"#),
    ]);
    let rest = GithubRest::with_api(api).unwrap();
    assert!(matches!(rest.create(&slug(), TOKEN, &new_pull()).unwrap(), Created::Opened(PullRef { number: 13, .. })));
    let retried: Value = serde_json::from_str(&seen.lock().unwrap()[1].body).unwrap();
    assert_eq!(retried["draft"], false);
}

#[test]
fn the_rest_client_reports_existing_pulls_and_refusals() {
    let (api, seen) = fake_api(vec![
        (422, r#"{"message":"Validation Failed","errors":[{"message":"A pull request already exists for acme:factory/t1."}]}"#),
        (200, r#"[{"number":4,"html_url":"https://github.com/acme/app/pull/4"}]"#),
        (200, "[]"),
        (403, r#"{"message":"Resource not accessible by integration"}"#),
        (500, "not json"),
        (422, r#"{"message":"Validation Failed","errors":[{"message":"No commits between main and factory/t1"}]}"#),
    ]);
    let rest = GithubRest::with_api(api).unwrap();
    assert_eq!(rest.create(&slug(), TOKEN, &new_pull()).unwrap(), Created::AlreadyOpen);
    assert_eq!(rest.find_open(&slug(), TOKEN, "factory/t1").unwrap(), Some(PullRef { number: 4, url: "https://github.com/acme/app/pull/4".into() }));
    assert!(seen.lock().unwrap()[1].url.contains("head=acme%3Afactory%2Ft1"), "{:?}", seen.lock().unwrap()[1].url);
    assert_eq!(rest.find_open(&slug(), TOKEN, "factory/t1").unwrap(), None);
    assert_eq!(rest.create(&slug(), TOKEN, &new_pull()).unwrap_err(), DeliveryError::Api { status: 403, message: "Resource not accessible by integration".into() });
    assert_eq!(rest.create(&slug(), TOKEN, &new_pull()).unwrap_err(), DeliveryError::Api { status: 500, message: "no message".into() });
    // Only "already exists" means an open pull request; any other 422 is a refusal.
    let refused = rest.create(&slug(), TOKEN, &new_pull()).unwrap_err();
    assert!(matches!(&refused, DeliveryError::Api { status: 422, message } if message.contains("No commits between")), "{refused:?}");
}

/// Commits `files` on top of the exported head and re-exports.
fn commit_on_top(r: &mut Repos, files: &[(&str, Option<&str>)], message: &str) {
    for (path, content) in files {
        let full = r.local.join(path);
        match content {
            Some(text) => {
                std::fs::create_dir_all(full.parent().unwrap()).unwrap();
                std::fs::write(&full, text).unwrap();
                ok(&r.local, &r.home, &["add", path]);
            }
            None => ok(&r.local, &r.home, &["rm", "-q", path]),
        }
    }
    ok(&r.local, &r.home, &["commit", "-qm", message]);
    r.exported.head = rev(&r.local, &r.home, "HEAD").unwrap();
    r.exported.commits += 1;
}

#[test]
fn a_branch_touching_workflows_is_refused_unless_allowed() {
    let mut r = repos();
    let pulls = FakePulls::default();
    // Lookalikes are fine.
    commit_on_top(&mut r, &[(".github/workflows.md", Some("notes")), (".github/workflowsx/a.yml", Some("x")), ("docs/.github/workflows/a.yml", Some("x"))], "lookalikes");
    deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap();

    commit_on_top(&mut r, &[(".github/workflows/exfil.yml", Some("on: push\njobs: {}\n"))], "add ci");
    let pushed_before = rev(&r.remote, &r.home, "refs/heads/factory/t1");
    let error = deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap_err();
    assert_eq!(error.code(), "workflow_change");
    assert!(error.to_string().contains("`.github/workflows/exfil.yml`"), "{error}");
    assert_eq!(rev(&r.remote, &r.home, "refs/heads/factory/t1"), pushed_before, "nothing was pushed");
    assert_eq!(pulls.created.lock().unwrap().len(), 1);

    let allowed = PullRequestDraft { allow_workflow_changes: true, ..draft() };
    deliver(&r.local, &slug(), &r.exported, &allowed, TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap();
    assert_eq!(rev(&r.remote, &r.home, "refs/heads/factory/t1").as_deref(), Some(r.exported.head.as_str()));

    // Changing or deleting one counts too, measured from the exported base.
    let workflow_base = r.exported.head.clone();
    for (files, message) in [
        (vec![(".github/workflows/exfil.yml", Some("on: pull_request\n"))], "edit ci"),
        (vec![(".github/workflows/exfil.yml", None)], "drop ci"),
    ] {
        r.exported.base = workflow_base.clone();
        r.exported.commits = 0;
        commit_on_top(&mut r, &files, message);
        assert_eq!(workflow_changes(&r.local, &r.exported).unwrap(), vec![".github/workflows/exfil.yml".to_string()], "{message}");
        assert_eq!(deliver(&r.local, &slug(), &r.exported, &draft(), TOKEN, &PushTarget::local(&r.remote), &pulls).unwrap_err().code(), "workflow_change");
    }
}
