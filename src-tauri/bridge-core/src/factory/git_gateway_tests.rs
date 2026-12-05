use super::*;

const A: &str = "1111111111111111111111111111111111111111";
const B: &str = "2222222222222222222222222222222222222222";
const ZERO: &str = "0000000000000000000000000000000000000000";

fn pkt(data: &str) -> Vec<u8> {
    format!("{:04x}{data}", data.len() + 4).into_bytes()
}

fn push(commands: &[String]) -> Vec<u8> {
    let mut body = Vec::new();
    for (index, command) in commands.iter().enumerate() {
        let line = if index == 0 { format!("{command}\0report-status side-band-64k agent=git/2.47\n") } else { format!("{command}\n") };
        body.extend(pkt(&line));
    }
    body.extend(b"0000");
    body.extend(b"PACK\x00\x00\x00\x02 not inspected");
    body
}

fn branch() -> TaskBranch {
    TaskBranch::new("factory/run-1/task-a").unwrap()
}

fn repo() -> RepoSlug {
    RepoSlug::parse("acme/app").unwrap()
}

#[test]
fn pkt_lines_read_flush_delim_data_and_ask_for_more() {
    assert_eq!(read_pkt(b"0000rest").unwrap(), Some((Pkt::Flush, 4)));
    assert_eq!(read_pkt(b"0001").unwrap(), Some((Pkt::Delim, 4)));
    assert_eq!(read_pkt(b"0002").unwrap(), Some((Pkt::ResponseEnd, 4)));
    assert_eq!(read_pkt(b"0009hello").unwrap(), Some((Pkt::Data(b"hello"), 9)));
    assert_eq!(read_pkt(b"0009hel").unwrap(), None);
    assert_eq!(read_pkt(b"00").unwrap(), None);
    assert_eq!(read_pkt(b"").unwrap(), None);
    assert_eq!(read_pkt(b"0004").unwrap(), Some((Pkt::Data(b""), 4)));
    for bad in [&b"0003"[..], b"zzzz", b"00g1", b"+001", b"fff1", b"\xff\xff\xff\xff"] {
        assert_eq!(read_pkt(bad).unwrap_err().code(), "malformed_push", "{bad:?}");
    }
    assert!(read_pkt(b"fff0").unwrap().is_none(), "65520 is the largest allowed length");
}

#[test]
fn a_push_to_the_task_branch_parses_and_passes() {
    let body = push(&[format!("{A} {B} refs/heads/factory/run-1/task-a")]);
    let updates = parse_ref_updates(&body).unwrap().unwrap();
    assert_eq!(updates, vec![RefUpdate { old: A.into(), new: B.into(), name: "refs/heads/factory/run-1/task-a".into() }]);
    assert_eq!(check_ref_updates(&updates, &branch()), Ok(()));
    // Creating the branch (old = zeros) is a push, not a delete.
    let create = parse_ref_updates(&push(&[format!("{ZERO} {B} refs/heads/factory/run-1/task-a")])).unwrap().unwrap();
    assert_eq!(check_ref_updates(&create, &branch()), Ok(()));
    // SHA-256 repositories use 64-hex ids.
    let long = format!("{} {} refs/heads/factory/run-1/task-a", "a".repeat(64), "b".repeat(64));
    assert!(parse_ref_updates(&push(&[long])).unwrap().is_some());
}

#[test]
fn any_other_ref_or_a_delete_is_refused() {
    for (commands, code) in [
        (vec![format!("{A} {B} refs/heads/main")], "ref_not_granted"),
        (vec![format!("{A} {B} refs/heads/factory/run-1/task-b")], "ref_not_granted"),
        (vec![format!("{A} {B} refs/heads/factory/run-1/task-a-evil")], "ref_not_granted"),
        (vec![format!("{A} {B} refs/tags/v1")], "ref_not_granted"),
        (vec![format!("{A} {B} refs/heads/factory/run-1/task-a/../../main")], "ref_not_granted"),
        (vec![format!("{A} {ZERO} refs/heads/factory/run-1/task-a")], "ref_delete_refused"),
        (
            vec![format!("{A} {B} refs/heads/factory/run-1/task-a"), format!("{A} {B} refs/heads/main")],
            "ref_not_granted",
        ),
    ] {
        let updates = parse_ref_updates(&push(&commands)).unwrap().unwrap();
        assert_eq!(check_ref_updates(&updates, &branch()).unwrap_err().code(), code, "{commands:?}");
    }
}

#[test]
fn malformed_or_endless_command_lists_are_refused() {
    let short = format!("{} {B} refs/heads/x", &A[..39]);
    let upper = format!("{} {B} refs/heads/x", A.to_uppercase().replace('1', "A"));
    let mixed = format!("{A} {} refs/heads/x", "b".repeat(64));
    for line in [
        "garbage".to_string(),
        format!("{A} {B}"),
        short,
        upper,
        mixed,
        format!("{A} {B} "),
        format!("{A} {B} refs/heads/a b"),
        "push-cert\0caps\n".to_string(),
    ] {
        let body = [pkt(&line), b"0000".to_vec()].concat();
        assert_eq!(parse_ref_updates(&body).unwrap_err().code(), "malformed_push", "{line:?}");
    }
    // Capabilities only on the first command.
    let body = [
        pkt(&format!("{A} {B} refs/heads/factory/run-1/task-a\0caps\n")),
        pkt(&format!("{A} {B} refs/heads/factory/run-1/task-a\0caps\n")),
        b"0000".to_vec(),
    ]
    .concat();
    assert_eq!(parse_ref_updates(&body).unwrap_err().code(), "malformed_push");
    // A delim packet has no place in a push.
    assert_eq!(parse_ref_updates(b"0001").unwrap_err().code(), "malformed_push");
    // Not finished yet: more bytes needed, not a refusal.
    let unfinished = pkt(&format!("{A} {B} refs/heads/factory/run-1/task-a\0caps\n"));
    assert_eq!(parse_ref_updates(&unfinished).unwrap(), None);
    assert_eq!(parse_ref_updates(&unfinished[..10]).unwrap(), None);
    // ...but a list that never ends within the limit is refused.
    let shallow = pkt(&format!("shallow {A}\n"));
    let endless: Vec<u8> = std::iter::repeat_n(shallow, MAX_COMMAND_BYTES / 50 + 10).flatten().collect();
    assert!(endless.len() > MAX_COMMAND_BYTES);
    assert_eq!(parse_ref_updates(&endless).unwrap_err().code(), "malformed_push");
    // Exactly at the limit is still fine: unfinished, or ended there.
    let (short, long) = (pkt(&format!("shallow {A}\n")), pkt(&format!("shallow {}\n", "c".repeat(64))));
    let longs = (0..short.len()).find(|n| (MAX_COMMAND_BYTES - n * long.len()) % short.len() == 0).unwrap();
    let shorts = (MAX_COMMAND_BYTES - longs * long.len()) / short.len();
    let at_limit: Vec<u8> = std::iter::repeat_n(long, longs)
        .chain(std::iter::repeat_n(short.clone(), shorts))
        .flatten()
        .collect();
    assert_eq!(at_limit.len(), MAX_COMMAND_BYTES);
    assert_eq!(parse_ref_updates(&at_limit).unwrap(), None);
    assert_eq!(parse_ref_updates(&[at_limit, b"0000".to_vec()].concat()).unwrap(), Some(vec![]));
    // ...but one that runs past the limit before it ends is refused.
    let ended_late = [endless.clone(), b"0000".to_vec()].concat();
    assert_eq!(parse_ref_updates(&ended_late).unwrap_err().code(), "malformed_push");
    let mut unfinished_big = vec![b'0'; MAX_COMMAND_BYTES + 1];
    unfinished_big[..4].copy_from_slice(b"fff0");
    assert_eq!(parse_ref_updates(&unfinished_big[..4]).unwrap(), None);
    // The most refs a push may carry fit within the byte limit...
    let most: Vec<String> = (0..MAX_REF_UPDATES).map(|_| format!("{A} {B} refs/heads/factory/run-1/task-a")).collect();
    assert_eq!(parse_ref_updates(&push(&most)).unwrap().unwrap().len(), MAX_REF_UPDATES);
    // ...and one more is too many.
    let many: Vec<String> = (0..=MAX_REF_UPDATES).map(|_| format!("{A} {B} refs/heads/factory/run-1/task-a")).collect();
    assert_eq!(parse_ref_updates(&push(&many)).unwrap_err().code(), "malformed_push");
}

#[test]
fn shallow_roots_may_lead_the_command_list() {
    let body = [pkt(&format!("shallow {A}\n")), pkt(&format!("{A} {B} refs/heads/factory/run-1/task-a\0caps\n")), b"0000".to_vec()].concat();
    assert_eq!(parse_ref_updates(&body).unwrap().unwrap().len(), 1);
    let late = [pkt(&format!("{A} {B} refs/heads/factory/run-1/task-a\0caps\n")), pkt(&format!("shallow {A}\n")), b"0000".to_vec()].concat();
    assert_eq!(parse_ref_updates(&late).unwrap_err().code(), "malformed_push");
    let bad = [pkt("shallow nothex\n"), b"0000".to_vec()].concat();
    assert_eq!(parse_ref_updates(&bad).unwrap_err().code(), "malformed_push");
}

#[test]
fn routes_name_the_granted_repo_and_a_smart_http_endpoint() {
    let repo = repo();
    assert_eq!(parse_route("GET", "/git/acme/app.git/info/refs?service=git-upload-pack", &repo), Ok(GitCall::Advertise(GitService::UploadPack)));
    assert_eq!(parse_route("GET", "/git/Acme/App/info/refs?service=git-receive-pack", &repo), Ok(GitCall::Advertise(GitService::ReceivePack)));
    assert_eq!(parse_route("POST", "/git/acme/app.git/git-upload-pack", &repo), Ok(GitCall::Rpc(GitService::UploadPack)));
    assert_eq!(parse_route("POST", "/git/acme/app.git/git-receive-pack", &repo), Ok(GitCall::Rpc(GitService::ReceivePack)));
    assert_eq!(GitCall::Advertise(GitService::ReceivePack).upstream_suffix(), "/info/refs?service=git-receive-pack");
    assert_eq!(GitCall::Rpc(GitService::UploadPack).upstream_suffix(), "/git-upload-pack");

    for (method, target, code) in [
        ("GET", "/git/acme/other.git/info/refs?service=git-upload-pack", "repo_not_granted"),
        ("GET", "/git/evil/app.git/info/refs?service=git-upload-pack", "repo_not_granted"),
        ("GET", "/git/../app.git/info/refs?service=git-upload-pack", "repo_not_granted"),
        ("GET", "/git/acme/%61pp.git/info/refs?service=git-upload-pack", "repo_not_granted"),
        ("GET", "/git/acme/app.git.git/info/refs?service=git-upload-pack", "repo_not_granted"),
        ("GET", "/git/acme/app.git/info/refs", "not_git_endpoint"),
        ("GET", "/git/acme/app.git/info/refs?service=git-upload-archive", "not_git_endpoint"),
        ("GET", "/git/acme/app.git/info/refs?service=git-upload-pack&x=1", "not_git_endpoint"),
        ("POST", "/git/acme/app.git/info/refs?service=git-upload-pack", "not_git_endpoint"),
        ("GET", "/git/acme/app.git/git-upload-pack", "not_git_endpoint"),
        ("POST", "/git/acme/app.git/git-receive-pack?x", "not_git_endpoint"),
        ("POST", "/git/acme/app.git/../../evil/git-receive-pack", "not_git_endpoint"),
        ("DELETE", "/git/acme/app.git/git-receive-pack", "not_git_endpoint"),
        ("GET", "/git/acme/app.git/HEAD", "not_git_endpoint"),
        ("GET", "/git/acme", "not_git_endpoint"),
        ("GET", "/other/acme/app.git/info/refs?service=git-upload-pack", "not_git_endpoint"),
    ] {
        assert_eq!(parse_route(method, target, &repo).unwrap_err().code(), code, "{method} {target}");
    }
}
