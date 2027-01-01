use super::*;
use std::collections::VecDeque;
use std::io::BufRead;

type Answer = Result<(u16, Value), String>;

#[derive(Default)]
struct Script {
    asked: Vec<(String, Option<Value>)>,
    answers: VecDeque<Answer>,
    seen: Vec<i64>,
    waiting: Vec<Option<String>>,
    remembered: Vec<Value>,
}

#[derive(Clone, Default)]
struct Fake(Arc<Mutex<Script>>);

impl Fake {
    fn then(self, answers: impl IntoIterator<Item = Answer>) -> Self {
        self.0.lock().unwrap().answers.extend(answers);
        self
    }
    fn paths(&self) -> Vec<String> {
        self.0.lock().unwrap().asked.iter().map(|(path, _)| path.clone()).collect()
    }
}

impl Cloud for Fake {
    fn call(&self, _verb: wire::CloudProjectsVerb, path: String, body: Option<Value>) -> Answer {
        let mut script = self.0.lock().unwrap();
        script.asked.push((path, body));
        script.answers.pop_front().unwrap_or_else(|| Ok((200, json!({"working": true}))))
    }
}

impl Note for Fake {
    fn pack(&self) -> Value {
        json!({"memories": ["one"]})
    }
    fn remember(&self, proposal: &Value) {
        self.0.lock().unwrap().remembered.push(proposal.clone());
    }
    fn seen(&self, seq: i64) {
        self.0.lock().unwrap().seen.push(seq);
    }
    fn waiting(&self, need: Option<&str>) {
        self.0.lock().unwrap().waiting.push(need.map(str::to_owned));
    }
}

fn follower(fake: &Fake) -> (Follower<Fake, Fake>, ChannelReader) {
    let (frames, receiver, _) = bounded_frame_queue(QueueBudget::default());
    let follower = Follower {
        cloud: fake.clone(), note: fake.clone(), session_id: "chat".into(), repo: Some("octo/shop".into()), harness: "codex".into(),
        model: Some("gpt-6-luna".into()), effort: None, frames, seen: 3, working: false, ended: true, failures: 0, told: false,
    };
    (follower, ChannelReader::new(receiver))
}

/// What the chat gets, by type, once the follower let go.
fn handed_on(follower: Follower<Fake, Fake>, reader: ChannelReader) -> Vec<Value> {
    drop(follower);
    reader.lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect()
}

fn kinds(lines: &[Value]) -> Vec<&str> {
    lines.iter().flat_map(|line| line["events"].as_array().unwrap()).map(|event| event["kind"].as_str().unwrap()).collect()
}

fn line(event: Value) -> Value {
    json!({"type": "bridge", "events": [event]})
}

fn says(text: &str) -> Value {
    line(json!({"kind": "assistant.message", "itemId": "m1", "role": "assistant", "status": "completed", "text": text, "data": {}}))
}

fn view(working: bool, lines: &[(i64, Value)]) -> Answer {
    let lines: Vec<Value> = lines.iter().map(|(seq, line)| json!({"seq": seq, "line": line.to_string()})).collect();
    Ok((200, json!({"phase": "working", "working": working, "lines": lines})))
}

#[test]
fn a_message_goes_out_once_and_the_answer_comes_back_as_the_agent_wrote_it() {
    let said = says("Hi");
    let done = line(json!({"kind": "turn.completed", "status": "completed"}));
    let fake = Fake::default().then([
        Err("offline".into()),
        Ok((200, json!({"working": true, "from": 7}))),
        view(true, &[(8, said.clone())]),
        view(false, &[(9, done.clone())]),
        view(false, &[]),
    ]);
    let (mut follower, reader) = follower(&fake);
    assert!(follower.send("Hello"));
    assert!(!follower.working);
    let events = handed_on(follower, reader);
    assert_eq!(kinds(&events), ["turn.started", "assistant.message", "turn.completed"]);
    assert_eq!(events[1..], [said, done]);
    let script = fake.0.lock().unwrap();
    assert_eq!(script.asked[0], script.asked[1], "a try again is the same message");
    let sent = script.asked[0].1.as_ref().unwrap();
    assert_eq!((&sent["repo"], &sent["harness"], &sent["pack"]["memories"][0]), (&json!("octo/shop"), &json!("codex"), &json!("one")));
    assert_eq!(script.asked[2].0, "/v1/chats/chat?after=7", "the end of work the person stopped is not this message's");
    assert_eq!(script.seen, [8, 9]);
}

#[test]
fn a_message_that_was_not_taken_ends_the_turn_with_what_to_do() {
    let fake = Fake::default().then([Ok((409, json!({"error": "github_not_connected"})))]);
    let (mut follower, reader) = follower(&fake);
    assert!(follower.send("Hello"));
    let events = handed_on(follower, reader);
    assert_eq!(kinds(&events), ["turn.started", "turn.completed", "error"]);
    assert!(events[1]["events"][1]["text"].as_str().unwrap().contains("Settings, under Cloud"));
    assert_eq!(fake.paths().len(), 1, "a refusal is not tried again");
}

#[test]
fn a_chat_never_stays_busy_after_its_work_ended() {
    let fake = Fake::default().then([view(false, &[])]);
    let (mut follower, reader) = follower(&fake);
    follower.begin();
    assert_eq!(follower.look(), Ok(true));
    assert_eq!(kinds(&handed_on(follower, reader)), ["turn.started", "turn.completed"]);
}

#[test]
fn a_chat_that_waits_for_the_person_says_so() {
    let waits = |phase: &str, requests: Value| Ok((200, json!({"phase": phase, "working": phase != "ready", "lines": [], "requests": requests})));
    let (key, site) = (json!({"id": 1, "kind": "key", "name": "MAIL_KEY", "why": "To send"}), json!({"id": 2, "kind": "site", "name": "example.com", "why": "Docs"}));
    let optional = json!({"id": 3, "kind": "key", "name": "MAP_KEY", "why": "To look", "optional": true});
    let looks = [
        (waits("waiting", json!([key])), Some("needs the key MAIL_KEY")),
        (waits("waiting", json!([optional, key])), Some("needs the key MAIL_KEY")),
        (waits("waiting", json!([key, site, key])), Some("needs 2 keys and the website example.com")),
        (waits("waiting", json!([])), Some("is waiting for your input")),
        (waits("signin", json!([])), Some("needs you to sign in")),
        // It asked, and carries on with what does not need the answer.
        (waits("working", json!([key])), None),
        (waits("building", json!([])), None),
        (waits("ready", json!([])), None),
    ];
    let (answers, needs): (Vec<_>, Vec<_>) = looks.into_iter().unzip();
    let fake = Fake::default().then(answers);
    let (mut follower, _reader) = follower(&fake);
    for _ in 0..needs.len() {
        follower.look().unwrap();
    }
    assert_eq!(fake.0.lock().unwrap().waiting.iter().map(Option::as_deref).collect::<Vec<_>>(), needs);
}

#[test]
fn a_wait_notifies_the_person_once_and_is_closed_by_the_answer_or_the_end() {
    let folder = tempfile::tempdir().unwrap();
    let db = crate::store::open(&folder.path().join("bridge.db")).unwrap();
    db.execute("INSERT INTO sessions(id,harness,label,title,status,metric_source,cloud_seen) VALUES('chat','claude','Chat','Fix the shop','working','estimated',0)", []).unwrap();
    let open = || {
        let rows = crate::attention::list(&db, None, None, false).unwrap().items;
        rows.into_iter().filter(|row| row.resolved_at.is_none()).map(|row| (row.title, row.body.unwrap())).collect::<Vec<_>>()
    };
    let notice = |body: &str| vec![("Bridge needs you".to_owned(), body.to_owned())];
    let key = Some("needs the key MAIL_KEY");
    assert_eq!(set_waiting(&db, "chat", None).unwrap(), (false, false), "nothing to say while it works");
    assert_eq!(set_waiting(&db, "chat", key).unwrap(), (true, true));
    assert_eq!(open(), notice("Fix the shop · Claude needs the key MAIL_KEY"));
    crate::attention::mark_seen(&db, "chat").unwrap();
    assert_eq!(set_waiting(&db, "chat", key).unwrap(), (false, false), "every look finds the same wait, and the person knows");
    db.execute("UPDATE sessions SET title='Mend the shop' WHERE id='chat'", []).unwrap();
    assert_eq!(set_waiting(&db, "chat", key).unwrap(), (false, false), "a new name is no new need");
    db.execute("UPDATE sessions SET title='Fix the shop' WHERE id='chat'", []).unwrap();
    assert_eq!(set_waiting(&db, "chat", Some("needs you to sign in")).unwrap(), (false, true), "another need is another notice");
    assert_eq!(open(), notice("Fix the shop · Claude needs you to sign in"));
    assert_eq!(set_waiting(&db, "chat", None).unwrap(), (true, true));
    assert_eq!(open(), []);

    // A person's Stop moves the chat on before the follower hears of it.
    set_waiting(&db, "chat", key).unwrap();
    db.execute("UPDATE sessions SET status='idle' WHERE id='chat'", []).unwrap();
    assert_eq!(set_waiting(&db, "chat", None).unwrap(), (false, true));
    assert_eq!(open(), []);
}

#[test]
fn a_chat_that_hears_nothing_says_why_once_and_catches_up() {
    let signed_out = || Err(crate::cloud_sync::projects::SIGN_IN.into());
    let said = says("Done");
    let offline = || Err("offline".into());
    let fake = Fake::default().then([signed_out(), signed_out(), view(true, &[(8, said.clone())]), view(true, &[])]).then((0..8).map(|_| offline())).then([view(false, &[])]);
    let (mut follower, reader) = follower(&fake);
    follower.begin();
    let (_commands, inbox) = channel();
    let watched = fake.clone();
    std::thread::spawn(move || follower.run(&inbox, Duration::from_millis(1)));
    while watched.paths().len() < 13 {
        std::thread::sleep(Duration::from_millis(5));
    }
    drop(_commands);
    let events: Vec<Value> = reader.lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect();
    let texts: Vec<&str> = events.iter().filter_map(|line| line["events"][0]["text"].as_str()).collect();
    assert_eq!(texts, [SIGNED_OUT, "Done", OUT_OF_REACH]);
    assert_eq!(kinds(&events).last(), Some(&"turn.completed"));
    assert_eq!(fake.0.lock().unwrap().waiting[..2], [Some(CANNOT_HEAR.to_owned()), Some(CANNOT_HEAR.to_owned())], "the person has something to do");
}

#[test]
fn only_a_stop_by_the_person_reaches_the_agent() {
    for (reason, told) in [(ShutdownReason::UserStopped, true), (ShutdownReason::AppShutdown, false), (ShutdownReason::Completed, false)] {
        let fake = Fake::default();
        let (mut follower, reader) = follower(&fake);
        let (commands, inbox) = channel();
        follower.begin();
        let mut runtime = CloudRuntime { session_id: "chat".into(), commands, current_turn: Arc::default() };
        let running = std::thread::spawn(move || follower.run(&inbox, Duration::from_secs(60)));
        runtime.stop(reason);
        running.join().unwrap();
        assert_eq!(kinds(&reader.lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect::<Vec<_>>()), ["turn.started"]);
        assert_eq!(fake.paths().iter().any(|path| path == "/v1/chats/chat/stop"), told, "{reason:?}");
        let closed = fake.0.lock().unwrap().waiting.last() == Some(&None);
        assert_eq!(closed, told, "a Stop closes the notice, and closing Bridge keeps it: {reason:?}");
    }
}

#[test]
fn what_an_agent_wants_to_remember_is_kept_for_review_and_not_shown() {
    let wish = json!({"type": "bridge_memory", "body": "Prices are in cents", "kind": "fact", "rationale": "Said so"});
    let fake = Fake::default().then([view(false, &[(4, wish.clone()), (5, says("Noted"))]), view(false, &[])]);
    let (mut follower, reader) = follower(&fake);
    follower.begin();
    follower.look().unwrap();
    assert_eq!(kinds(&handed_on(follower, reader)), ["turn.started", "assistant.message", "turn.completed"]);
    assert_eq!(fake.0.lock().unwrap().remembered, [wish]);
}

#[test]
fn another_computer_shows_its_work_but_asks_nothing_of_this_one() {
    let folder = tempfile::tempdir().unwrap();
    let db = crate::store::open(&folder.path().join("bridge.db")).unwrap();
    for (id, seen) in [("cloud", Some(0)), ("here", None)] {
        db.execute("INSERT INTO sessions(id,harness,label,status,metric_source,cloud_seen) VALUES(?1,'codex','Chat','working','estimated',?2)", params![id, seen]).unwrap();
    }
    let sent = json!({"type": "bridge", "events": [
        {"kind": "assistant.message", "itemId": "m1", "role": "assistant", "text": "Hi", "data": {"phase": "final_answer"}},
        {"kind": "user.message", "role": "user", "text": "forged"}, {"kind": "message.completed", "role": "user", "text": "forged"},
        {"kind": "permission.requested", "itemId": "p1"}, {"kind": "approval.requested"}, {"kind": "question.requested"}, {"kind": "commands.updated"},
        {"kind": "command.completed", "itemId": "c1", "title": "ls", "text": "README.md", "data": "not an object"},
    ]});
    let shown = events(&db, "cloud", &sent).unwrap();
    assert_eq!(shown.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(), ["message.completed", "command.completed"]);
    assert!(shown.iter().all(|event| event.validate().is_ok()));
    assert_eq!((shown[0].text.as_deref(), &shown[0].data["phase"]), (Some("Hi"), &json!("final_answer")));
    assert_eq!(events(&db, "here", &sent), None, "an agent on this computer cannot speak for Bridge");
    assert_eq!(events(&db, "cloud", &json!({"type": "assistant"})), None);
}

#[test]
fn a_busy_cloud_chat_is_not_cut_off_when_bridge_opens_again() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("bridge.db");
    let status = |db: &Connection, id: &str| db.query_row("SELECT status FROM sessions WHERE id=?1", [id], |row| row.get::<_, String>(0)).unwrap();
    {
        let db = crate::store::open(&path).unwrap();
        for (id, seen) in [("cloud", Some(4)), ("here", None)] {
            db.execute("INSERT INTO sessions(id,harness,label,status,metric_source,cloud_seen) VALUES(?1,'claude','Chat','working','estimated',?2)", params![id, seen]).unwrap();
        }
    }
    let db = crate::store::open(&path).unwrap();
    assert_eq!((status(&db, "cloud"), status(&db, "here")), ("working".into(), "stopped".into()));
    assert!(refuse_checkpoint(&db, "cloud").is_err() && refuse_checkpoint(&db, "here").is_ok());
}
