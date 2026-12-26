use super::event::tests::{direct, envelope};
use super::*;
use serde_json::{json, Value};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::time::Instant;
use tungstenite::{Message, WebSocket};

pub(super) const APP: &str = "xapp-1-A1-1-secretapp";
pub(super) const BOT: &str = "xoxb-1-secretbot";
const LIMIT: Duration = Duration::from_secs(15);

/// A local Slack: the Web API on one port, Socket Mode on another. The test
/// holds each socket the bot opens.
pub(super) struct Slack {
    pub(super) api: &'static str,
    sockets: mpsc::Receiver<WebSocket<TcpStream>>,
    pub(super) posts: mpsc::Receiver<Value>,
    /// Methods that answer with this error instead.
    pub(super) refuse: Arc<Mutex<Vec<(&'static str, &'static str)>>>,
    /// Every other call that writes: the method and its fields.
    pub(super) writes: Arc<Mutex<Vec<(String, Value)>>>,
    /// What the reading methods answer.
    pub(super) reads: Arc<Mutex<std::collections::HashMap<&'static str, Value>>>,
    /// What each message shows now, by its timestamp.
    pub(super) shown: Arc<Mutex<std::collections::HashMap<String, Shown>>>,
    /// The bot token's scopes as `auth.test` names them. None: not named.
    pub(super) scopes: Arc<Mutex<Option<String>>>,
}

/// One of the bot's messages as Slack shows it.
#[derive(Debug, Clone, Default)]
pub(super) struct Shown {
    pub text: String,
    pub blocks: String,
    /// Still being written with `chat.appendStream`.
    pub streaming: bool,
    /// The id, title and status of each task card, in the order Slack
    /// first got them.
    pub cards: Vec<(String, String, String)>,
    /// The cards as the stream ended, before any edit.
    pub ended: Vec<(String, String, String)>,
}

/// Slack's limit on Markdown in one stream.
const STREAM_CHARS: usize = 12_000;

/// Apply a stream's chunks to what the message shows, as Slack does. A
/// mention written raw would call that person.
fn stream(shown: &mut Shown, chunks: Option<&String>) -> Result<(), &'static str> {
    let Some(chunks) = chunks else { return Ok(()) };
    let Ok(Value::Array(chunks)) = serde_json::from_str::<Value>(chunks) else { return Err("invalid_chunks") };
    for chunk in chunks {
        match chunk["type"].as_str() {
            Some("markdown_text") => {
                let text = chunk["text"].as_str().ok_or("invalid_chunks")?;
                let mut whole = shown.text.clone();
                whole.push_str(text);
                let (prose, code) = prose_and_code(&whole);
                if prose.contains("<@") || prose.contains("<!") {
                    return Err("bridge_test_raw_mention");
                }
                if ["&lt;", "&gt;", "&amp;"].iter().any(|escape| code.contains(escape)) {
                    return Err("bridge_test_escape_shown_in_code");
                }
                shown.text = whole;
                if shown.text.chars().count() > STREAM_CHARS {
                    return Err("msg_too_long");
                }
            }
            Some("task_update") => {
                let (Some(id), Some(title)) = (chunk["id"].as_str(), chunk["title"].as_str()) else { return Err("invalid_chunks") };
                if id.is_empty() || title.is_empty() {
                    return Err("invalid_chunks");
                }
                if ["&lt;", "&gt;", "&amp;"].iter().any(|escape| title.contains(escape)) {
                    return Err("bridge_test_escape_shown_in_title");
                }
                let card = (id.to_owned(), title.to_owned(), chunk["status"].as_str().unwrap_or_default().to_owned());
                match shown.cards.iter_mut().find(|(known, ..)| known == id) {
                    Some(known) => *known = card,
                    None => shown.cards.push(card),
                }
            }
            _ => return Err("invalid_chunks"),
        }
    }
    Ok(())
}

/// Why Slack refuses a call whatever its method does.
fn malformed(method: &str, bearer: &str, wanted: &str, fields: &std::collections::HashMap<String, String>) -> Option<&'static str> {
    if bearer != format!("Bearer {wanted}") {
        Some("invalid_auth")
    } else if method == "chat.update" && fields.get("parse").map(String::as_str) != Some("none") {
        // Without it Slack turns `main.rs:2` into an address and breaks the code around it.
        Some("bridge_test_parse_missing")
    } else if fields.contains_key("markdown_text") && fields.contains_key("chunks") {
        Some("streaming_mode_mismatch")
    } else if fields.get("blocks").is_some_and(|blocks| !matches!(serde_json::from_str(blocks), Ok(Value::Array(_)))) {
        Some("invalid_blocks_format")
    } else {
        None
    }
}

/// Apply a write to message `ts`, as Slack does.
fn change(all: &mut std::collections::HashMap<String, Shown>, method: &str, ts: &str, fields: &std::collections::HashMap<String, String>) -> Result<(), &'static str> {
    match (method, all.get_mut(ts)) {
        (_, None) => Err("message_not_found"),
        ("chat.update", Some(message)) if message.streaming => Err("streaming_state_conflict"),
        ("chat.update", Some(message)) => {
            // An edit replaces the whole message, the streamed cards too.
            let blocks = fields.get("blocks").cloned().unwrap_or_default();
            let cards = serde_json::from_str::<Vec<Value>>(&blocks).unwrap_or_default().iter().filter(|block| block["type"] == "task_card").map(|card| [&card["task_id"], &card["title"], &card["status"]].map(|field| field.as_str().unwrap_or_default().to_owned()).into()).collect();
            *message = Shown { text: fields.get("text").cloned().unwrap_or_default(), blocks, cards, ..message.clone() };
            Ok(())
        }
        ("chat.delete", Some(_)) => {
            all.remove(ts);
            Ok(())
        }
        (_, Some(message)) if !message.streaming => Err("message_not_in_streaming_state"),
        (stop, Some(message)) => {
            message.streaming = stop != "chat.stopStream";
            let outcome = stream(message, fields.get("chunks"));
            if !message.streaming {
                // Slack marks a card still running at the stop as failed.
                for (_, _, status) in message.cards.iter_mut().filter(|(.., status)| status == "in_progress") {
                    *status = "error".into();
                }
                message.ended = message.cards.clone();
            }
            outcome
        }
    }
}

/// Streamed Markdown split as Slack reads it: code blocks and closed code
/// spans are code, and Slack shows them as written.
fn prose_and_code(text: &str) -> (String, String) {
    let (mut prose, mut code, mut fenced) = (String::new(), String::new(), false);
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            code.push_str(line);
            continue;
        }
        let mut parts = line.split('`').peekable();
        let mut inside = false;
        while let Some(part) = parts.next() {
            let closed = parts.peek().is_some();
            if inside && closed { code.push_str(part) } else { prose.push_str(part) }
            inside = !inside;
        }
        prose.push('\n');
    }
    (prose, code)
}

/// Slack's socket address, and each connection the bot opens there.
fn socket_server() -> (String, mpsc::Receiver<WebSocket<TcpStream>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let ws = format!("ws://{}/link?ticket=secretticket", listener.local_addr().unwrap());
    let (socket_tx, sockets) = mpsc::channel();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            if let Ok(socket) = tungstenite::accept(stream) {
                socket.get_ref().set_read_timeout(Some(LIMIT)).unwrap();
                if socket_tx.send(socket).is_err() {
                    return;
                }
            }
        }
    });
    (ws, sockets)
}

pub(super) fn slack() -> Slack {
    let (ws, sockets) = socket_server();
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let api: &'static str = Box::leak(format!("http://{}", server.server_addr().to_ip().unwrap()).into_boxed_str());
    let (post_tx, posts) = mpsc::channel();
    let refuse: Arc<Mutex<Vec<(&'static str, &'static str)>>> = Arc::default();
    let refusals = refuse.clone();
    let writes: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
    let reads: Arc<Mutex<std::collections::HashMap<&'static str, Value>>> = Arc::default();
    let shown: Arc<Mutex<std::collections::HashMap<String, Shown>>> = Arc::default();
    let scopes = Arc::new(Mutex::new(Some(format!("{},reactions:write,files:read", SCOPES.join(",")))));
    let (written, canned, showing, granted) = (writes.clone(), reads.clone(), shown.clone(), scopes.clone());
    let mut posted = 0;
    std::thread::spawn(move || {
        for mut request in server.incoming_requests() {
            let method = request.url().trim_start_matches('/').to_owned();
            let bearer = request.headers().iter().find(|h| h.field.equiv("Authorization")).map(|h| h.value.to_string()).unwrap_or_default();
            let mut body = String::new();
            request.as_reader().read_to_string(&mut body).unwrap();
            let fields: std::collections::HashMap<String, String> =
                reqwest::Url::parse(&format!("http://x/?{body}")).unwrap().query_pairs().into_owned().collect();
            let wanted = if method == "apps.connections.open" { APP } else { BOT };
            let refusal = refusals.lock().unwrap().iter().find(|(name, _)| *name == method).map(|(_, error)| *error);
            let answer = if let Some(error) = refusal.or_else(|| malformed(&method, &bearer, wanted, &fields)) {
                json!({ "ok": false, "error": error })
            } else {
                match method.as_str() {
                    "auth.test" => json!({ "ok": true, "url": "https://acme.slack.com/", "team_id": "T1", "team": "Bridge", "user_id": "UBOT", "user": "bridge", "bot_id": "B1" }),
                    "bots.info" => json!({ "ok": true, "bot": { "app_id": "A1" } }),
                    "apps.connections.open" => json!({ "ok": true, "url": ws }),
                    "users.info" => json!({ "ok": true, "user": { "name": "sam", "profile": { "display_name": "Sam" } } }),
                    "chat.postMessage" => {
                        posted += 1;
                        let ts = format!("9.{posted}");
                        let text = fields.get("text").or(fields.get("markdown_text")).cloned().unwrap_or_default();
                        showing.lock().unwrap().insert(ts.clone(), Shown { text, blocks: fields.get("blocks").cloned().unwrap_or_default(), ..Shown::default() });
                        let mut post = json!(fields);
                        post["posted"] = json!(ts);
                        post_tx.send(post).ok();
                        let to = fields["channel"].replace('U', "D");
                        json!({ "ok": true, "ts": ts, "channel": to })
                    }
                    "chat.startStream" => {
                        let asker = fields.contains_key("recipient_user_id") && fields.contains_key("recipient_team_id");
                        if !fields.contains_key("thread_ts") {
                            json!({ "ok": false, "error": "invalid_thread_ts" })
                        } else if fields["channel"].starts_with('C') && !asker {
                            json!({ "ok": false, "error": "missing_recipient_user_id" })
                        } else {
                            posted += 1;
                            let ts = format!("9.{posted}");
                            let mut message = Shown { streaming: true, ..Shown::default() };
                            match stream(&mut message, fields.get("chunks")) {
                                Ok(()) => {
                                    showing.lock().unwrap().insert(ts.clone(), message);
                                    let mut post = json!(fields);
                                    post["posted"] = json!(ts);
                                    post["method"] = json!(method);
                                    post_tx.send(post).ok();
                                    json!({ "ok": true, "ts": ts, "channel": fields["channel"] })
                                }
                                Err(error) => json!({ "ok": false, "error": error }),
                            }
                        }
                    }
                    "chat.appendStream" | "chat.stopStream" | "chat.update" | "chat.delete" => {
                        written.lock().unwrap().push((method.clone(), json!(fields)));
                        let mut all = showing.lock().unwrap();
                        let ts = fields.get("ts").cloned().unwrap_or_default();
                        let outcome = change(&mut all, &method, &ts, &fields);
                        match outcome {
                            Ok(()) => json!({ "ok": true }),
                            Err(error) => json!({ "ok": false, "error": error }),
                        }
                    }
                    "chat.postEphemeral" | "agents.sessions.setStatus" => {
                        written.lock().unwrap().push((method.clone(), json!(fields)));
                        json!({ "ok": true })
                    }
                    read if canned.lock().unwrap().contains_key(read) => {
                        written.lock().unwrap().push((method.clone(), json!(fields)));
                        canned.lock().unwrap()[read].clone()
                    }
                    "conversations.replies" | "conversations.history" => json!({ "ok": true, "messages": [] }),
                    other => panic!("unexpected {other}"),
                }
            };
            let mut response = tiny_http::Response::from_string(answer.to_string());
            if let Some(scopes) = granted.lock().unwrap().clone().filter(|_| method == "auth.test") {
                response.add_header(tiny_http::Header::from_bytes("x-oauth-scopes", scopes).unwrap());
            }
            request.respond(response).ok();
        }
    });
    Slack { api, sockets, posts, refuse, writes, reads, shown, scopes }
}

impl Slack {
    fn socket(&self) -> WebSocket<TcpStream> {
        let mut socket = self.sockets.recv_timeout(LIMIT).expect("the bot opens a connection");
        socket.send(Message::Text(json!({ "type": "hello" }).to_string().into())).unwrap();
        socket
    }

    pub(super) fn post(&self) -> Value {
        self.posts.recv_timeout(LIMIT).expect("the bot posts")
    }

    /// What message `ts` shows, once it is no longer being written.
    pub(super) fn finished(&self, ts: &str) -> Option<Shown> {
        self.shown.lock().unwrap().get(ts).filter(|message| !message.streaming).cloned()
    }

    /// A press of Slack's Stop button: Slack itself ends the message's stream.
    pub(super) fn stop_button(&self, ts: &str) {
        if let Some(message) = self.shown.lock().unwrap().get_mut(ts) {
            message.streaming = false;
        }
    }

    pub(super) fn silent(&self) {
        assert!(self.posts.recv_timeout(Duration::from_millis(700)).is_err(), "the bot must not post");
    }
}

/// Send one event and wait until the bot acknowledges it.
pub(super) fn deliver(socket: &mut WebSocket<TcpStream>, event: &Value) {
    socket.send(Message::Text(event.to_string().into())).unwrap();
    loop {
        if let Message::Text(text) = socket.read().expect("an acknowledgement") {
            assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), json!({ "envelope_id": event["envelope_id"] }));
            return;
        }
    }
}

pub(super) fn eventually(what: &str, check: impl Fn() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed() < LIMIT, "{what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub(super) fn install() -> (tempfile::TempDir, Arc<BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    (dir, core)
}

pub(super) fn tokens(app: &str, bot: &str) -> ConnectSlackParams {
    ConnectSlackParams { app_token: app.into(), bot_token: bot.into() }
}

/// Connected, linked to U1, with the link's own reply already read.
pub(super) fn linked(core: &Arc<BridgeCore>, slack: &Slack) -> WebSocket<TcpStream> {
    let code = connect_with(core, &tokens(APP, BOT), slack.api).unwrap().link_code.unwrap();
    start_with(core.clone(), slack.api);
    let mut socket = slack.socket();
    deliver(&mut socket, &direct("EvLink", "U1", &format!(" {} ", code.to_lowercase())));
    assert_eq!(slack.post()["text"], answers::LINKED);
    socket
}

#[test]
fn the_code_links_its_sender_and_a_direct_message_gets_connected() {
    let ((_dir, core), slack) = (install(), slack());
    let mut socket = linked(&core, &slack);
    let now = status(&core).unwrap();
    assert_eq!(now.state, SlackConnectionState::Connected);
    assert_eq!(now.owner.unwrap().name, "Sam");
    assert_eq!((now.link_code, now.last_error), (None, None));

    let hello = direct("Ev1", "U1", "hello");
    deliver(&mut socket, &hello);
    let post = slack.post();
    assert_eq!((&post["text"], &post["channel"], &post["thread_ts"]), (&json!(answers::CONNECTED), &json!("D1"), &Value::Null));
    deliver(&mut socket, &hello);
    slack.silent();
    core.retire();
}

#[test]
fn only_the_owner_in_the_connected_workspace_gets_an_answer() {
    let ((_dir, core), slack) = (install(), slack());
    let mut socket = linked(&core, &slack);
    deliver(&mut socket, &direct("Ev1", "U2", "hello"));
    assert_eq!(slack.post()["text"], "I answer only people that <@U1> has added. They can add you in Bridge, in Settings, Slack.");
    let mut elsewhere = direct("Ev2", "U1", "hello");
    elsewhere["payload"]["team_id"] = json!("T2");
    deliver(&mut socket, &elsewhere);
    slack.silent();
    let kept: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM slack_events WHERE event_id='Ev2'", [], |r| r.get(0)).unwrap();
    assert_eq!(kept, 0, "another workspace's message is not kept");
    deliver(&mut socket, &envelope("Ev3", json!({ "type": "app_mention", "user": "U1", "channel": "C1", "ts": "5.5", "text": "<@UBOT> hi" })));
    assert_eq!(slack.post()["thread_ts"], "5.5", "a mention is answered in its thread");
    core.retire();
}

#[test]
fn a_wrong_code_or_one_posted_in_a_channel_links_nobody() {
    let ((_dir, core), slack) = (install(), slack());
    let code = connect_with(&core, &tokens(APP, BOT), slack.api).unwrap().link_code.unwrap();
    start_with(core.clone(), slack.api);
    let mut socket = slack.socket();
    deliver(&mut socket, &envelope("Ev1", json!({ "type": "app_mention", "user": "U2", "channel": "C1", "ts": "5.5", "text": format!("<@UBOT> {code}") })));
    slack.silent();
    deliver(&mut socket, &direct("Ev2", "U2", "ZZZZZZZZ"));
    assert_eq!(slack.post()["text"], answers::SEND_CODE);
    assert_eq!(status(&core).unwrap().owner, None);
    core.retire();
}

#[test]
fn a_dropped_connection_comes_back_and_a_repeat_after_it_is_known() {
    let ((_dir, core), slack) = (install(), slack());
    let mut socket = linked(&core, &slack);
    let hello = direct("Ev1", "U1", "hello");
    deliver(&mut socket, &hello);
    slack.post();
    drop(socket);
    let mut socket = slack.socket();
    eventually("connected again", || status(&core).unwrap().state == SlackConnectionState::Connected);
    deliver(&mut socket, &hello);
    slack.silent();
    socket.send(Message::Text(json!({ "type": "disconnect", "reason": "refresh_requested" }).to_string().into())).unwrap();
    let mut socket = slack.socket();
    deliver(&mut socket, &direct("Ev2", "U1", "hello"));
    slack.post();
    core.retire();
}

#[test]
fn a_message_that_slack_would_not_take_is_answered_later() {
    let ((_dir, core), slack) = (install(), slack());
    let connected = store::Connected {
        id: "later".into(),
        workspace: SlackWorkspace { id: "T1".into(), ..Default::default() },
        bot_user_id: "UBOT".into(),
        owner: Some(bridge_protocol::messages::SlackPerson { id: "U1".into(), name: "Sam".into() }),
        link_code: None,
        url: None,
    };
    store::save_tokens("later", APP, BOT).unwrap();
    {
        let db = core.db.lock().unwrap();
        store::save(&db, &connected).unwrap();
        let event::Frame::Envelope { ask: Some(ask), .. } = event::decode(&direct("Ev1", "U1", "hello").to_string()) else { panic!() };
        assert!(store::take(&db, &ask, chrono::Utc::now()).unwrap());
    }
    assert!(answers::pass(&core, "http://127.0.0.1:1").is_err(), "Slack is out of reach");
    assert_eq!(answers::pass(&core, slack.api), Ok(true));
    assert_eq!(slack.post()["text"], answers::CONNECTED);
    assert_eq!(answers::pass(&core, slack.api), Ok(false));
    let text: String = core.db.lock().unwrap().query_row("SELECT ask FROM slack_events", [], |r| r.get(0)).unwrap();
    assert_eq!(text, "", "what was written is not kept after the answer");
}

#[test]
fn a_revoked_token_stops_the_retries_and_says_so() {
    let ((_dir, core), slack) = (install(), slack());
    connect_with(&core, &tokens(APP, BOT), slack.api).unwrap();
    slack.refuse.lock().unwrap().push(("apps.connections.open", "token_revoked"));
    start_with(core.clone(), slack.api);
    eventually("the failure shows", || status(&core).unwrap().state == SlackConnectionState::Failed);
    assert!(status(&core).unwrap().last_error.unwrap().contains("turned off a token"));
    // New tokens start it again without a restart.
    slack.refuse.lock().unwrap().clear();
    connect_with(&core, &tokens(APP, BOT), slack.api).unwrap();
    let _socket = slack.socket();
    eventually("connected", || status(&core).unwrap().state == SlackConnectionState::Connected);
    core.retire();
}

#[test]
fn refused_tokens_are_never_kept() {
    let ((_dir, core), slack) = (install(), slack());
    for (app, bot, says) in [
        (BOT, APP, "starts with xapp-"),
        (APP, "xoxp-1-user", "starts with xoxb-"),
        (APP, "xoxb-1 2", "starts with xoxb-"),
        (APP, "xoxb-wrong", "did not accept a token"),
        ("xapp-1-A1-wrong", BOT, "did not accept a token"),
    ] {
        let error = connect_with(&core, &tokens(app, bot), slack.api).unwrap_err().to_string();
        assert!(error.contains(says), "{error}");
        assert!(!error.contains("secret"), "{error}");
        assert_eq!(status(&core).unwrap(), SlackStatus { can_save: true, ..Default::default() });
    }
}

#[test]
fn two_apps_tokens_are_refused_together() {
    let ((_dir, core), slack) = (install(), slack());
    assert_eq!(app_of_token(APP), Some("A1"));
    assert_eq!(app_of_token("xapp-odd"), None);
    slack.refuse.lock().unwrap().push(("bots.info", "missing_scope"));
    assert!(connect_with(&core, &tokens(APP, BOT), slack.api).is_ok(), "Slack may not say which app a bot is from");
}

#[test]
fn new_tokens_keep_the_owner_and_disconnect_forgets_everything() {
    let ((_dir, core), slack) = (install(), slack());
    let _socket = linked(&core, &slack);
    let first = store::load(&core.db.lock().unwrap()).unwrap().unwrap().id;
    let again = connect_with(&core, &tokens(APP, BOT), slack.api).unwrap();
    assert_eq!(again.owner.unwrap().id, "U1");
    assert_eq!(again.link_code, None);
    let second = store::load(&core.db.lock().unwrap()).unwrap().unwrap().id;
    assert!(store::read_tokens(&first).is_none(), "the old tokens are gone");
    assert!(store::read_tokens(&second).is_some());
    let mut socket = slack.socket();

    assert_eq!(disconnect(&core).unwrap(), SlackStatus { can_save: true, ..Default::default() });
    assert!(store::read_tokens(&second).is_none());
    let left: i64 = core.db.lock().unwrap().query_row("SELECT COUNT(*) FROM slack_events", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0);
    while let Ok(message) = socket.read() {
        if matches!(message, Message::Close(_)) {
            break;
        }
    }
    core.retire();
}

#[test]
fn no_table_holds_a_token() {
    let ((_dir, core), slack) = (install(), slack());
    connect_with(&core, &tokens(APP, BOT), slack.api).unwrap();
    let db = core.db.lock().unwrap();
    let payload: String = db.query_row("SELECT payload FROM configuration_entries WHERE kind='slack_bot'", [], |r| r.get(0)).unwrap();
    assert!(!payload.contains("secret") && !payload.contains("xoxb") && !payload.contains("xapp"), "{payload}");
}

#[test]
fn link_codes_are_readable_and_differ() {
    let codes: std::collections::HashSet<String> = (0..200).map(|_| store::new_link_code()).collect();
    assert_eq!(codes.len(), 200);
    assert!(codes.iter().all(|code| code.len() == 8 && !code.contains(['0', '1', 'I', 'O'])));
}

#[test]
fn done_messages_are_forgotten_after_two_days_and_waiting_ones_are_not() {
    let (_dir, core) = install();
    let db = core.db.lock().unwrap();
    let old = chrono::Utc::now() - chrono::Duration::days(3);
    for id in ["done", "waiting"] {
        let event::Frame::Envelope { ask: Some(ask), .. } = event::decode(&direct(id, "U1", "x").to_string()) else { panic!() };
        store::take(&db, &ask, old).unwrap();
    }
    store::finish(&db, "done").unwrap();
    store::prune(&db, chrono::Utc::now()).unwrap();
    assert_eq!(store::waiting(&db).unwrap()[0].event_id, "waiting");
    let left: i64 = db.query_row("SELECT COUNT(*) FROM slack_events", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 1);
}

#[test]
fn the_fake_slack_refuses_what_slack_refuses_in_a_stream() {
    let slack = slack();
    let web = super::web::Web::new(slack.api).unwrap();
    let refused = |result: Result<String, SlackError>| match result {
        Err(SlackError::Refused(code)) => code,
        other => panic!("{other:?}"),
    };
    let text = |text: &str| json!([{ "type": "markdown_text", "text": text }]).to_string();
    let call = |method: &str, fields: &[(&str, &str)]| refused(web.call(method, BOT, fields).map(|_| String::new()));
    assert_eq!(call("chat.startStream", &[("channel", "D1"), ("chunks", &text("Hi"))]), "invalid_thread_ts");
    assert_eq!(refused(web.start_stream(BOT, "C1", "1.1", None, &text("Hi"))), "missing_recipient_user_id");
    assert_eq!(refused(web.start_stream(BOT, "D1", "1.1", None, &text("Hi <@U2>"))), "bridge_test_raw_mention");
    assert_eq!(refused(web.start_stream(BOT, "D1", "1.1", None, &text("Hi `a &lt; b`"))), "bridge_test_escape_shown_in_code");
    let card = json!([{ "type": "task_update", "id": "a", "title": "Read a &amp; b", "status": "in_progress" }]).to_string();
    assert_eq!(refused(web.start_stream(BOT, "D1", "1.1", None, &card)), "bridge_test_escape_shown_in_title");
    for nameless in [json!({ "type": "task_update", "title": "Read", "status": "complete" }), json!({ "type": "task_update", "id": "a", "title": "", "status": "complete" })] {
        assert_eq!(refused(web.start_stream(BOT, "D1", "1.1", None, &json!([nameless]).to_string())), "invalid_chunks");
    }
    let update = |id: &str, title: &str, status: &str| json!({ "type": "task_update", "id": id, "title": title, "status": status });
    let cards = web.start_stream(BOT, "D1", "3.1", None, &json!([update("a", "Read", "in_progress"), update("b", "Run", "in_progress")]).to_string()).unwrap();
    web.append_stream(BOT, "D1", &cards, &json!([update("a", "Read 2", "complete")]).to_string()).unwrap();
    web.stop_stream(BOT, "D1", &cards, None).unwrap();
    let shown: Vec<_> = slack.finished(&cards).unwrap().cards.into_iter().map(|(id, title, status)| format!("{id} {title} {status}")).collect();
    assert_eq!(shown, ["a Read 2 complete", "b Run error"], "a card keeps its place, and one left running at the stop fails");
    let code = web.start_stream(BOT, "D1", "2.1", None, &text("Run `git <x>")).unwrap();
    assert_eq!(refused(web.append_stream(BOT, "D1", &code, &text(" <@U2>`, then <@U3>")).map(|()| String::new())), "bridge_test_raw_mention");
    web.append_stream(BOT, "D1", &code, &text(" <@U2>`, then &lt;@U3&gt;")).unwrap();
    assert_eq!(refused(web.start_stream(BOT, "D1", "1.1", None, &text(&"a".repeat(12_001)))), "msg_too_long");
    assert_eq!(call("chat.startStream", &[("channel", "D1"), ("thread_ts", "1.1"), ("chunks", &text("Hi")), ("markdown_text", "Hi")]), "streaming_mode_mismatch");
    let ts = web.start_stream(BOT, "C1", "1.1", Some(("U1", "T1")), &text("Hi")).unwrap();
    assert_eq!(refused(web.update(BOT, "C1", &ts, "Edited", "[]").map(|()| String::new())), "streaming_state_conflict");
    assert_eq!(refused(web.append_stream(BOT, "C1", &ts, &text(&"a".repeat(12_000))).map(|()| String::new())), "msg_too_long");
    web.stop_stream(BOT, "C1", &ts, None).unwrap();
    assert_eq!(refused(web.append_stream(BOT, "C1", &ts, &text("more")).map(|()| String::new())), "message_not_in_streaming_state");
    web.update(BOT, "C1", &ts, "Edited", "[]").unwrap();
}
