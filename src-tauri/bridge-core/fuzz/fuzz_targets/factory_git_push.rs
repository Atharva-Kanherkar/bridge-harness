//! A sandbox's `git-receive-pack` request body and smart-HTTP route through
//! the git gateway's parsers. Nothing panics; an accepted command list is
//! bounded and well formed; and a list the ref check accepts names only the
//! task's own branch and deletes nothing.
//!
//! Input: the first line is `METHOD target` for the route parser, the rest is
//! the request body.
#![no_main]

use bridge_core::factory::git_gateway::{check_ref_updates, parse_ref_updates, parse_route, read_pkt, GitCall};
use bridge_core::factory::git_tokens::{RepoSlug, TaskBranch};
use libfuzzer_sys::fuzz_target;

const BRANCH: &str = "factory/run-1/task-a";

fuzz_target!(|data: &[u8]| {
    let (head, body) = match data.iter().position(|b| *b == b'\n') {
        Some(newline) => (&data[..newline], &data[newline + 1..]),
        None => (&data[..0], data),
    };
    let head = String::from_utf8_lossy(head);
    let (method, target) = head.split_once(' ').unwrap_or((&head, ""));
    let repo = RepoSlug::parse("acme/app").unwrap();
    if let Ok(call) = parse_route(method, target, &repo) {
        let lower = target.to_ascii_lowercase();
        assert!(lower.starts_with("/git/acme/app/") || lower.starts_with("/git/acme/app.git/"), "{target}");
        match call {
            GitCall::Advertise(_) => assert_eq!(method, "GET"),
            GitCall::Rpc(_) => assert_eq!(method, "POST"),
        }
    }

    let _ = read_pkt(body);
    // An empty list (a bare flush) is a push that updates nothing.
    let Ok(Some(updates)) = parse_ref_updates(body) else { return };
    assert!(updates.len() <= 64, "bounded: {}", updates.len());
    for update in &updates {
        assert!(matches!(update.old.len(), 40 | 64) && update.old.len() == update.new.len());
        assert!(update.old.bytes().chain(update.new.bytes()).all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert!(!update.name.is_empty() && !update.name.bytes().any(|b| b.is_ascii_control() || b == b' '));
    }
    let branch = TaskBranch::new(BRANCH).unwrap();
    if check_ref_updates(&updates, &branch).is_ok() {
        for update in &updates {
            assert_eq!(update.name, format!("refs/heads/{BRANCH}"));
            assert!(!update.new.bytes().all(|b| b == b'0'), "a delete is never granted");
        }
    }
});
