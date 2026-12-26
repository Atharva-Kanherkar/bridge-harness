//! Team playbooks from Bridge (#1440) against the fake cloud: a proposal
//! goes out as the signed-in person marked `via: "chat"`, a chat only ever
//! drafts, and a draft reaches the cloud only when the person sends it.

use super::*;
use crate::playbooks;
use bridge_protocol::messages::{self as wire, PlaybookDraftAction};
use crate::BridgeError;
use rusqlite::params;

const TEAM: &str = "own_team_eng";

struct Mac {
    _dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
}

impl Mac {
    /// Ana's Mac, signed in, with Org and its Platform team synced, pointed at `cloud`.
    fn new(cloud: &FakeCloud) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let core = Arc::new(BridgeCore::for_tests(dir.path()));
        {
            let db = core.db.lock().unwrap();
            db.execute("INSERT INTO bridge_account(id, user_id, email, name, signed_in_at) VALUES(1, 'ana', 'ana@example.com', 'Ana', 'now')", []).unwrap();
            db.execute_batch(
                "INSERT INTO sync_owners(person_id, owner_id, kind, name, org_id, parent_owner_id, role, workos_organization_id, updated_at)
                 VALUES('ana','own_personal','person','Ana',NULL,NULL,'owner',NULL,'2026-12-17T00:00:00Z'),
                       ('ana','own_org_1','org','Org','org_1',NULL,'member',NULL,'2026-12-17T00:00:00Z'),
                       ('ana','own_team_eng','team','Platform','org_1','own_org_1','member',NULL,'2026-12-17T00:00:00Z');",
            )
            .unwrap();
        }
        core.sync.set_access(crate::cloud_sync::CloudAccess { config: Some(cloud.config.clone()), auth: Arc::new(FakeAuth::with("tok_a")), account_available: true });
        Self { _dir: dir, core }
    }

    /// A chat session, incognito or not.
    fn chat(&self, id: &str, incognito: bool) {
        let db = self.core.db.lock().unwrap();
        db.execute_batch(
            "INSERT OR IGNORE INTO projects(id,name,path,created_at) VALUES('p','p','/tmp/p','now');
             INSERT OR IGNORE INTO workspaces(id,project_id,title,branch,path,status,created_at) VALUES('w','p','w','main','/tmp/w','active','now');",
        )
        .unwrap();
        db.execute("INSERT INTO sessions(id,workspace_id,harness,label,status,metric_source) VALUES(?1,'w','claude',?1,'idle','reported')", params![id]).unwrap();
        db.execute("UPDATE sessions SET incognito=?2 WHERE id=?1", params![id, i64::from(incognito)]).unwrap();
    }

    fn drafts(&self) -> Vec<wire::PlaybookDraft> {
        playbooks::drafts(&self.core.db.lock().unwrap()).unwrap()
    }
}

fn cloud() -> FakeCloud {
    let cloud = cloud_with(&[("ana", "tok_a")]);
    cloud.with(|state| state.team_owners = vec![TEAM.into()]);
    cloud
}

fn proposals(cloud: &FakeCloud) -> Vec<(String, Value)> {
    cloud.with(|state| state.playbook_proposals.clone())
}

#[test]
fn propose_sends_the_body_as_the_signed_in_person_from_chat() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    let made = playbooks::propose(
        &mac.core,
        &wire::ProposePlaybookParams {
            org_id: "org_1".into(),
            target_owner_id: TEAM.into(),
            title: "  Run the payments tests ".into(),
            text: "Run bun test payments\nbefore you push.".into(),
            rule_kind: None,
            path_globs: vec!["payments/**".into()],
            reason: Some("Failed pushes".into()),
        },
    )
    .unwrap();
    assert_eq!((made.playbook_id.as_str(), made.status.as_str(), made.title.as_str()), ("pb_1", "candidate", "Run the payments tests"));
    let sent = proposals(&cloud);
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "ana");
    assert_eq!(
        sent[0].1,
        json!({ "kind": "rule", "target_owner_id": TEAM, "title": "Run the payments tests", "text": "Run bun test payments\nbefore you push.",
            "rule_kind": "code_prefer", "path_globs": ["payments/**"], "reason": "Failed pushes", "via": "chat" })
    );
    assert!(cloud.with(|state| state.credentials.iter().any(|(token, _, url)| token.as_deref() == Some("tok_a") && url.ends_with("/playbooks/proposals"))));

    let mine = playbooks::list_mine(&mac.core, "org_1").unwrap();
    assert_eq!(mine.proposals.iter().map(|item| item.playbook_id.as_str()).collect::<Vec<_>>(), ["pb_1"]);
    assert_eq!(mine.max_open_proposals, 5);
}

#[test]
fn propose_refuses_bad_fields_before_any_request_and_words_the_cloud_refusals() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    let params = |title: &str, text: &str, target: &str| wire::ProposePlaybookParams {
        org_id: "org_1".into(),
        target_owner_id: target.into(),
        title: title.into(),
        text: text.into(),
        rule_kind: None,
        path_globs: vec![],
        reason: None,
    };
    let before = cloud.with(|state| state.requests.len());
    for (title, text) in [("", "x"), ("Tab\there", "x"), (&"t".repeat(121) as &str, "x"), ("Key", "use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnop")] {
        assert!(playbooks::propose(&mac.core, &params(title, text, TEAM)).is_err(), "{title:?}");
    }
    assert_eq!(cloud.with(|state| state.requests.len()), before, "nothing was sent");

    let message = |error: BridgeError| error.to_string();
    let other = message(playbooks::propose(&mac.core, &params("Lint", "Run the linter.", "own_team_other")).unwrap_err());
    assert!(other.contains("only to a team you belong to"), "{other}");
    cloud.with(|state| state.playbook_refusal = Some((409, "too_many_proposals".into())));
    let full = message(playbooks::propose(&mac.core, &params("Lint", "Run the linter.", TEAM)).unwrap_err());
    assert!(full.contains("5 proposals waiting"), "{full}");
}

#[test]
fn a_chat_only_drafts_and_the_draft_reaches_the_cloud_when_the_person_sends_it() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    mac.chat("chat_1", false);
    let before = cloud.with(|state| state.requests.len());
    let (status, answer) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "Lint first", "text": "Run the linter before tests.", "team": "platform", "reason": "Ana asked" }));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["drafted"], true);
    assert!(answer["note"].as_str().unwrap().contains("Nothing was sent"));
    assert_eq!(cloud.with(|state| state.requests.len()), before, "a chat never reaches Bridge Cloud");
    let drafts = mac.drafts();
    assert_eq!(drafts.len(), 1);
    assert_eq!((drafts[0].target_owner_id.as_deref(), drafts[0].target_name.as_deref(), drafts[0].org_name.as_str()), (Some(TEAM), Some("Platform"), "Org"));

    let sent = playbooks::resolve_draft(&mac.core, &wire::ResolvePlaybookDraftParams { draft_id: drafts[0].draft_id.clone(), action: PlaybookDraftAction::Send, target_owner_id: None }).unwrap();
    assert!(sent.drafts.is_empty());
    assert_eq!(sent.proposed.map(|playbook| playbook.title), Some("Lint first".into()));
    let body = &proposals(&cloud)[0].1;
    assert_eq!((body["via"].as_str(), body["target_owner_id"].as_str(), body["reason"].as_str()), (Some("chat"), Some(TEAM), Some("Ana asked")));
}

#[test]
fn a_failed_send_keeps_the_draft_and_discard_sends_nothing() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    mac.chat("chat_1", false);
    let (status, _) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "Lint", "text": "Run the linter." }));
    assert_eq!(status, 200);
    let draft = mac.drafts().remove(0);
    assert_eq!(draft.target_owner_id, None, "no team named, so the person picks one");
    let resolve = |action, target: Option<&str>| {
        playbooks::resolve_draft(&mac.core, &wire::ResolvePlaybookDraftParams { draft_id: draft.draft_id.clone(), action, target_owner_id: target.map(str::to_owned) })
    };
    assert!(resolve(PlaybookDraftAction::Send, None).unwrap_err().to_string().contains("Choose the team"));
    cloud.with(|state| state.playbook_refusal = Some((409, "playbook_duplicate".into())));
    assert!(resolve(PlaybookDraftAction::Send, Some(TEAM)).unwrap_err().to_string().contains("already waiting"));
    assert_eq!(mac.drafts().len(), 1, "a refused send keeps the draft");
    let before = cloud.with(|state| state.requests.len());
    assert!(resolve(PlaybookDraftAction::Discard, None).unwrap().drafts.is_empty());
    assert_eq!(cloud.with(|state| state.requests.len()), before);
    assert!(resolve(PlaybookDraftAction::Discard, None).unwrap_err().to_string().contains("gone"));
}

#[test]
fn another_person_on_this_mac_never_sees_or_sends_the_drafts() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    mac.chat("chat_1", false);
    let (status, _) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "Lint", "text": "Run the linter.", "team": TEAM }));
    assert_eq!(status, 200);
    let draft = mac.drafts().remove(0);
    mac.core.db.lock().unwrap().execute("UPDATE bridge_account SET user_id='bo'", []).unwrap();
    assert!(mac.drafts().is_empty());
    let send = wire::ResolvePlaybookDraftParams { draft_id: draft.draft_id.clone(), action: PlaybookDraftAction::Send, target_owner_id: None };
    assert!(playbooks::resolve_draft(&mac.core, &send).unwrap_err().to_string().contains("gone"));
    assert!(proposals(&cloud).is_empty());
    mac.core.db.lock().unwrap().execute("UPDATE bridge_account SET user_id='ana'", []).unwrap();
    assert_eq!(mac.drafts().len(), 1, "Ana's draft waits for her");
}

#[test]
fn a_chat_draft_is_refused_when_incognito_unknown_or_too_many() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    mac.chat("secret", true);
    mac.chat("chat_1", false);
    let (status, answer) = playbooks::propose_from_chat(&mac.core, "secret", &json!({ "title": "Lint", "text": "Run the linter." }));
    assert_eq!(status, 403, "{answer}");
    assert!(answer["error"].as_str().unwrap().contains("incognito"));
    let (status, answer) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "Lint", "text": "Run it.", "required": true }));
    assert_eq!(status, 400, "{answer}");
    let (status, answer) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "Lint", "text": "Run it.", "team": "Nobody" }));
    assert_eq!(status, 400);
    assert!(answer["error"].as_str().unwrap().contains("not in a team called"));
    let (status, _) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "Lint", "text": "Run\u{0007} it." }));
    assert_eq!(status, 400);
    for index in 0..playbooks::MAX_DRAFTS_PER_CHAT {
        let (status, answer) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": format!("Rule {index}"), "text": "Run it." }));
        assert_eq!(status, 200, "{answer}");
    }
    let (status, _) = playbooks::propose_from_chat(&mac.core, "chat_1", &json!({ "title": "One more", "text": "Run it." }));
    assert_eq!(status, 429);
    assert!(mac.drafts().iter().all(|draft| draft.session_id == "chat_1"));
}

fn draft_context() -> Value {
    json!({
        "context_id": "pctx_1", "target_owner_id": TEAM, "target_kind": "team", "target_name": "Platform",
        "period": { "from": "2026-11-20", "to": "2026-12-17" },
        "digest": "Playbook context for the team \"Platform\".\n\nOpen findings:\n- E1 [high] A tool fails", "evidence": ["E1"], "live": [], "untrusted": ["Platform"]
    })
}

fn draft_params() -> wire::DraftOrgPlaybookParams {
    wire::DraftOrgPlaybookParams { org_id: "org_1".into(), target_owner_id: TEAM.into(), finding_id: Some(format!("fnd_{}", "a".repeat(32))) }
}

#[test]
fn a_draft_fetches_the_context_and_posts_as_the_signed_in_person() {
    let cloud = cloud();
    cloud.with(|state| state.playbook_context = Some(draft_context()));
    let mac = Mac::new(&cloud);
    let context = crate::org_playbooks::fetch_context(&mac.core, &draft_params()).unwrap();
    assert_eq!(context.context_id, "pctx_1");
    assert_eq!(context.judge.evidence, ["E1"]);
    assert_eq!(context.judge.untrusted, ["Platform"]);
    let queries = cloud.with(|state| state.playbook_context_queries.clone());
    assert_eq!(queries, [format!("target={TEAM}&finding=fnd_{}", "a".repeat(32))]);

    let body = json!({ "context_id": "pctx_1", "harness": "claude", "model": "m", "proposal": {
        "title": "Read errors", "text": "Read the error before retrying.", "rule_kind": "code_prefer", "path_globs": [],
        "primary_metric": null, "reason": "Tools fail.", "evidence": ["E1"], "replaces": null } });
    let made = crate::org_playbooks::post_draft(&mac.core, "org_1", &body).unwrap();
    assert_eq!(made.title, "Read errors");
    assert_eq!(made.status, "candidate");
    let drafts = cloud.with(|state| state.playbook_drafts.clone());
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].0, "ana");
    assert_eq!(drafts[0].1, body);
}

#[test]
fn a_draft_reports_the_cloud_refusals_in_words() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    // No context: the target is not theirs.
    let refused = crate::org_playbooks::fetch_context(&mac.core, &draft_params()).unwrap_err();
    assert_eq!(refused, "You cannot draft a playbook for that team in this organization.");
    cloud.with(|state| state.playbook_refusal = Some((422, "playbook_unsupported".into())));
    let unsupported = crate::org_playbooks::post_draft(&mac.core, "org_1", &json!({})).unwrap_err();
    assert_eq!(unsupported, "Bridge Cloud refused the rule: A playbook may not copy text a device sent.");
    cloud.with(|state| state.playbook_refusal = Some((404, "playbook_context_not_found".into())));
    let gone = crate::org_playbooks::post_draft(&mac.core, "org_1", &json!({})).unwrap_err();
    assert!(gone.starts_with("The playbook context expired or was already used"), "{gone}");
}

#[test]
fn a_draft_with_malformed_ids_is_an_error_before_any_call() {
    let cloud = cloud();
    let mac = Mac::new(&cloud);
    for params in [
        wire::DraftOrgPlaybookParams { org_id: "org/../x".into(), target_owner_id: TEAM.into(), finding_id: None },
        wire::DraftOrgPlaybookParams { org_id: "org_1".into(), target_owner_id: "a/b".into(), finding_id: None },
        wire::DraftOrgPlaybookParams { org_id: "org_1".into(), target_owner_id: TEAM.into(), finding_id: Some("fnd_x&y=1".into()) },
    ] {
        assert!(matches!(crate::org_playbooks::run(&mac.core, &params), Err(BridgeError::Invalid(_))), "{params:?}");
    }
    assert!(cloud.with(|state| state.playbook_context_queries.is_empty()));
}
