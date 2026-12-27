use super::*;
use std::collections::VecDeque;
use std::io::BufRead;

type Answer = Result<(u16, Value), String>;

#[derive(Default)]
struct Script {
    asked: Vec<(String, Option<Value>)>,
    answers: VecDeque<Answer>,
    seen: Vec<i64>,
    waiting: Vec<bool>,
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
    fn seen(&self, seq: i64) {
        self.0.lock().unwrap().seen.push(seq);
    }
    fn waiting(&self, waiting: bool) {
        self.0.lock().unwrap().waiting.push(waiting);
    }
}

fn follower(fake: &Fake) -> (Follower<Fake, Fake>, ChannelReader) {
    let (frames, receiver, _) = bounded_frame_queue(QueueBudget::default());
    let follower = Follower {
        cloud: fake.clone(), note: fake.clone(), session_id: "chat".into(), repo: Some("octo/shop".into()),
        model: Some("claude-opus-5-6".into()), effort: None, frames, seen: 3, working: false, ended: true, failures: 0, told: false,
    };
    (follower, ChannelReader::new(receiver))
}

/// What the chat gets, by type, once the follower let go.
fn handed_on(follower: Follower<Fake, Fake>, reader: ChannelReader) -> Vec<Value> {
    drop(follower);
    reader.lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect()
}

fn kinds(events: &[Value]) -> Vec<&str> {
    events.iter().map(|event| event["type"].as_str().unwrap()).collect()
}

fn view(working: bool, lines: &[(i64, Value)]) -> Answer {
    let lines: Vec<Value> = lines.iter().map(|(seq, line)| json!({"seq": seq, "line": line.to_string()})).collect();
    Ok((200, json!({"phase": "working", "working": working, "lines": lines})))
}

#[test]
fn a_message_goes_out_once_and_the_answer_comes_back_as_the_agent_wrote_it() {
    let said = json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "Hi"}]}});
    let done = json!({"type": "result", "subtype": "success", "result": "Hi"});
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
    assert_eq!(kinds(&events), ["system", "assistant", "result"]);
    assert_eq!(events[1..], [said, done]);
    let script = fake.0.lock().unwrap();
    assert_eq!(script.asked[0], script.asked[1], "a try again is the same message");
    assert_eq!(script.asked[0].1.as_ref().unwrap()["repo"], "octo/shop");
    assert_eq!(script.asked[2].0, "/v1/chats/chat?after=7", "the end of work the person stopped is not this message's");
    assert_eq!(script.seen, [8, 9]);
}

#[test]
fn a_message_that_was_not_taken_ends_the_turn_with_what_to_do() {
    let fake = Fake::default().then([Ok((409, json!({"error": "github_not_connected"})))]);
    let (mut follower, reader) = follower(&fake);
    assert!(follower.send("Hello"));
    let events = handed_on(follower, reader);
    assert_eq!(kinds(&events), ["system", "result"]);
    assert_eq!(events[1]["is_error"], true);
    assert!(events[1]["result"].as_str().unwrap().contains("Settings, under Cloud"));
    assert_eq!(fake.paths().len(), 1, "a refusal is not tried again");
}

#[test]
fn a_chat_never_stays_busy_after_its_work_ended() {
    let fake = Fake::default().then([view(false, &[])]);
    let (mut follower, reader) = follower(&fake);
    follower.begin();
    assert_eq!(follower.look(), Ok(true));
    assert_eq!(kinds(&handed_on(follower, reader)), ["system", "result"]);
}

#[test]
fn a_chat_that_waits_for_the_person_says_so() {
    let waits = |phase: &str| Ok((200, json!({"phase": phase, "working": true, "lines": []})));
    let fake = Fake::default().then([waits("waiting"), waits("signin"), waits("working"), waits("building")]);
    let (mut follower, _reader) = follower(&fake);
    for _ in 0..4 {
        follower.look().unwrap();
    }
    assert_eq!(fake.0.lock().unwrap().waiting, [true, true, false, false]);
}

#[test]
fn a_chat_that_hears_nothing_says_why_once_and_catches_up() {
    let signed_out = || Err(crate::cloud_sync::projects::SIGN_IN.into());
    let said = json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "Done"}]}});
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
    let texts: Vec<&str> = events.iter().filter_map(|event| event["message"]["content"][0]["text"].as_str()).collect();
    assert_eq!(texts, [SIGNED_OUT, "Done", OUT_OF_REACH]);
    assert_eq!(kinds(&events).last(), Some(&"result"));
    assert_eq!(fake.0.lock().unwrap().waiting[..2], [true, true], "the person has something to do");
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
        assert_eq!(kinds(&reader.lines().map(|line| serde_json::from_str(&line.unwrap()).unwrap()).collect::<Vec<_>>()), ["system"]);
        assert_eq!(fake.paths().iter().any(|path| path == "/v1/chats/chat/stop"), told, "{reason:?}");
    }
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
