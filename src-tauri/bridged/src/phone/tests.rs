//! The listener end to end on loopback: a test phone built from
//! `bridge_phone_link`'s client half pairs, signs in and calls methods.

use super::*;
use bridge_core::phone_link::DEFAULT_PORT;
use bridge_phone_link::{ClientHandshake, DeviceKey, LinkContext, PairingOffer, RejectCode, Session};
use bridge_protocol::messages::PhoneLinkSettings;
use serde_json::{json, Value};
use std::net::Ipv4Addr;
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;

struct Mac {
    _dir: tempfile::TempDir,
    core: Arc<BridgeCore>,
    state: Arc<DaemonState>,
    supervisor: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Mac {
    fn drop(&mut self) {
        self.state.shutting_down.request();
        self.core.phone_link.wake_supervisor();
        if let Some(supervisor) = self.supervisor.take() {
            drop(supervisor.join());
        }
    }
}

fn mac(handshake_timeout: Duration) -> Mac {
    mac_on(handshake_timeout, Arc::new(|| vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]), RECHECK)
}

fn mac_on(handshake_timeout: Duration, addresses: Addresses, recheck: Duration) -> Mac {
    crate::test_agents::allow_only(&[]);
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(
        BridgeCore::boot(bridge_core::BootConfig {
            data_dir: dir.path().to_path_buf(),
            browser_extension_path: dir.path().join("no-extension"),
            events: None,
        })
        .unwrap(),
    );
    let mut state = DaemonState::for_tests(Duration::from_secs(2));
    Arc::get_mut(&mut state).unwrap().handshake_timeout = handshake_timeout;
    let events = EventHub::start(&core);
    phone_link::save_settings(&core, &PhoneLinkSettings { enabled: true, port: 0 }).unwrap();
    let supervisor = {
        let (core, state) = (core.clone(), state.clone());
        std::thread::spawn(move || supervise(core, state, events, addresses, recheck))
    };
    let mac = Mac { _dir: dir, core, state, supervisor: Some(supervisor) };
    wait_until(|| mac.port().is_some());
    mac
}

impl Mac {
    fn port(&self) -> Option<u16> {
        phone_link::status(&self.core).unwrap().port
    }

    fn offer(&self) -> PairingOffer {
        let port = self.port().unwrap();
        let made = phone_link::create_offer_with(&self.core, vec![format!("ws://127.0.0.1:{port}")]).unwrap();
        PairingOffer::decode(&made.link, chrono::Utc::now().timestamp_millis() as u64).unwrap()
    }
}

fn wait_until(done: impl FnMut() -> bool) {
    wait_until_within(Duration::from_secs(5), done);
}

fn wait_until_within(limit: Duration, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + limit;
    while !done() {
        assert!(Instant::now() < deadline, "timed out");
        std::thread::sleep(Duration::from_millis(20));
    }
}

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

fn open(port: u16) -> Socket {
    let (socket, _) = tungstenite::connect(format!("ws://127.0.0.1:{port}/")).unwrap();
    if let MaybeTlsStream::Plain(stream) = socket.get_ref() {
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    }
    socket
}

/// The key agreement, from the phone's side.
fn agree(socket: &mut Socket, host_key: [u8; 32]) -> Session {
    let client = ClientHandshake::new(&mut OsRng, host_key, LinkContext::direct()).unwrap();
    socket.send(Message::text(client.hello_text())).unwrap();
    let Message::Text(ready) = socket.read().unwrap() else { panic!("expected e2ee_ready") };
    client.finish(ready.as_str()).unwrap()
}

struct Phone {
    socket: Socket,
    session: Session,
}

fn sign_in_with(mac: &Mac, request: impl FnOnce(&[u8; 32]) -> AuthRequest, host_key: [u8; 32]) -> Result<Phone, RejectCode> {
    let mut socket = open(mac.port().unwrap());
    let mut session = agree(&mut socket, host_key);
    let request = request(session.transcript_hash());
    socket.send(Message::binary(session.seal_text(&request.to_text()).unwrap())).unwrap();
    let Message::Binary(frame) = socket.read().unwrap() else { panic!("expected a sealed reply") };
    let (_, reply) = session.open(&frame).unwrap();
    match AuthReply::parse(std::str::from_utf8(&reply).unwrap()).unwrap() {
        AuthReply::Authenticated { protocol_version, min_phone_version, .. } => {
            assert_eq!((protocol_version, min_phone_version), (PHONE_API_VERSION, MIN_PHONE_API_VERSION));
            Ok(Phone { socket, session })
        }
        AuthReply::Rejected(code) => Err(code),
    }
}

fn pair(mac: &Mac, offer: &PairingOffer, key: &DeviceKey) -> Result<Phone, RejectCode> {
    sign_in_with(
        mac,
        |th| AuthRequest::ticket(key, th, &offer.device_id, &offer.ticket, "Test phone", PHONE_API_VERSION),
        offer.host_key_bytes().unwrap(),
    )
}

fn again(mac: &Mac, offer: &PairingOffer, key: &DeviceKey) -> Result<Phone, RejectCode> {
    sign_in_with(mac, |th| AuthRequest::device_key(key, th, &offer.device_id, PHONE_API_VERSION), offer.host_key_bytes().unwrap())
}

impl Phone {
    fn send(&mut self, value: Value) {
        let sealed = self.session.seal_text(&value.to_string()).unwrap();
        self.socket.send(Message::binary(sealed)).unwrap();
    }

    /// The next response, skipping notifications.
    fn recv(&mut self) -> Value {
        loop {
            let Message::Binary(frame) = self.socket.read().unwrap() else { continue };
            let (_, payload) = self.session.open(&frame).unwrap();
            let value: Value = serde_json::from_slice(&payload).unwrap();
            if value.get("id").is_some() {
                return value;
            }
        }
    }

    fn call(&mut self, id: u64, method: &str, params: Value) -> Value {
        let mut request = json!({ "jsonrpc": "2.0", "id": id, "method": method });
        if !params.is_null() {
            request["params"] = params;
        }
        self.send(request);
        self.recv()
    }

    fn handshake(&mut self) -> Value {
        self.call(
            0,
            "protocol/handshake",
            json!({
                "protocolVersion": { "major": bridge_protocol::PROTOCOL_VERSION.major, "minor": bridge_protocol::PROTOCOL_VERSION.minor },
                "client": { "name": "phone-test", "version": "0" },
            }),
        )
    }

    /// True once the Mac has closed the socket.
    fn closed_within(&mut self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            match self.socket.read() {
                Ok(Message::Close(_)) | Err(_) => return true,
                Ok(_) => {}
            }
        }
        false
    }
}

#[test]
fn a_phone_pairs_signs_in_again_and_calls_only_its_methods() {
    let mac = mac(Duration::from_secs(5));
    let offer = mac.offer();
    let key = DeviceKey::generate(&mut OsRng);

    let mut phone = pair(&mac, &offer, &key).unwrap();
    let accepted = phone.handshake();
    assert!(accepted.get("result").is_some(), "{accepted}");
    assert_eq!(phone.call(1, "health/health", json!(null))["error"], Value::Null);
    wait_until(|| phone_link::status(&mac.core).unwrap().devices.first().is_some_and(|device| device.connected));

    // Not on the allowlist: indistinguishable from a method that does not exist.
    let refused = phone.call(2, "phone/reset_phone_link", json!(null));
    let unknown = phone.call(3, "nothing/at_all", json!(null));
    assert_eq!(refused["error"]["code"], unknown["error"]["code"]);
    assert_eq!(refused["error"]["message"], "unknown method phone/reset_phone_link");
    assert_eq!(phone_link::status(&mac.core).unwrap().devices.len(), 1, "the reset never ran");
    drop(phone);

    // The ticket is spent; the device key is the way back in.
    assert_eq!(pair(&mac, &offer, &key).err(), Some(RejectCode::TicketUsed));
    let mut phone = again(&mac, &offer, &key).unwrap();
    assert!(phone.handshake().get("result").is_some());
}

#[test]
fn a_cancelled_code_no_longer_pairs() {
    let mac = mac(Duration::from_secs(5));
    let offer = mac.offer();
    phone_link::cancel_offer(&mac.core, &offer.device_id).unwrap();
    assert_eq!(pair(&mac, &offer, &DeviceKey::generate(&mut OsRng)).err(), Some(RejectCode::UnknownDevice));
}

#[test]
fn revoking_closes_the_live_socket_and_refuses_the_key() {
    let mac = mac(Duration::from_secs(5));
    let offer = mac.offer();
    let key = DeviceKey::generate(&mut OsRng);
    let mut phone = pair(&mac, &offer, &key).unwrap();
    phone.handshake();
    phone_link::revoke_device(&mac.core, &offer.device_id).unwrap();
    assert!(phone.closed_within(Duration::from_secs(3)));
    assert_eq!(again(&mac, &offer, &key).err(), Some(RejectCode::Revoked));
}

#[test]
fn turning_the_link_off_closes_phones_and_the_port() {
    let mac = mac(Duration::from_secs(5));
    let offer = mac.offer();
    let key = DeviceKey::generate(&mut OsRng);
    let mut phone = pair(&mac, &offer, &key).unwrap();
    phone.handshake();
    let port = mac.port().unwrap();
    phone_link::save_settings(&mac.core, &PhoneLinkSettings { enabled: false, port: DEFAULT_PORT }).unwrap();
    assert!(phone.closed_within(Duration::from_secs(3)));
    wait_until(|| TcpStream::connect(("127.0.0.1", port)).is_err());
}

#[test]
fn a_busy_port_moves_only_while_no_phone_is_paired() {
    let mac = mac(Duration::from_secs(5));
    let blocker = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let busy = blocker.local_addr().unwrap().port();

    // Nobody paired: it moves, and saves where it went so it stays there.
    phone_link::save_settings(&mac.core, &PhoneLinkSettings { enabled: true, port: busy }).unwrap();
    wait_until(|| phone_link::settings(&mac.core).unwrap().port != busy);
    let moved = phone_link::settings(&mac.core).unwrap().port;
    wait_until(|| mac.port() == Some(moved));
    assert!(phone_link::status(&mac.core).unwrap().last_error.is_none());

    // A paired phone knows the Mac by its port: it waits for it, and says why.
    drop(pair(&mac, &mac.offer(), &DeviceKey::generate(&mut OsRng)).unwrap());
    phone_link::save_settings(&mac.core, &PhoneLinkSettings { enabled: true, port: busy }).unwrap();
    wait_until(|| phone_link::status(&mac.core).unwrap().last_error.is_some());
    let status = phone_link::status(&mac.core).unwrap();
    assert!(!status.listening);
    assert!(status.last_error.unwrap().starts_with(&format!("Port {busy} is in use")));
    assert_eq!(status.settings.port, busy, "the port paired phones know is kept");

    // Freed, it is taken on the next recheck.
    drop(blocker);
    wait_until_within(RECHECK * 2, || mac.port() == Some(busy));
}

#[test]
fn the_listener_follows_the_macs_addresses_on_one_port() {
    let v4 = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let v6 = IpAddr::V6(std::net::Ipv6Addr::LOCALHOST);
    let current = Arc::new(Mutex::new(vec![v4]));
    let source = current.clone();
    let mac = mac_on(Duration::from_secs(5), Arc::new(move || source.lock().unwrap().clone()), Duration::from_millis(200));
    let port = mac.port().unwrap();
    let answers = |address: IpAddr| TcpStream::connect((address, port)).is_ok();
    assert!(answers(v4));
    assert!(!answers(v6), "an address the Mac does not offer is not bound");

    // A new network joins on the same port, so paired phones keep finding it.
    *current.lock().unwrap() = vec![v4, v6];
    wait_until_within(RECHECK * 2, || answers(v6));
    assert_eq!(mac.port(), Some(port));

    // Gone from the Mac, gone from the listener.
    *current.lock().unwrap() = vec![v6];
    wait_until_within(RECHECK * 2, || !answers(v4));
    assert!(answers(v6));

    // No network a phone could use: nothing listens, and the status says why.
    *current.lock().unwrap() = vec![];
    wait_until_within(RECHECK * 2, || mac.port().is_none());
    let error = phone_link::status(&mac.core).unwrap().last_error.unwrap();
    assert!(error.contains("Connect to Wi-Fi or Tailscale"), "{error}");
}

#[test]
fn a_wrong_host_key_never_gets_a_ready() {
    let mac = mac(Duration::from_secs(5));
    let mut socket = open(mac.port().unwrap());
    let client = ClientHandshake::new(&mut OsRng, [9u8; 32], LinkContext::direct()).unwrap();
    socket.send(Message::text(client.hello_text())).unwrap();
    // The Mac answers with its own key; the phone's pin refuses it.
    let Message::Text(ready) = socket.read().unwrap() else { panic!("expected e2ee_ready") };
    assert!(client.finish(ready.as_str()).is_err());
}

#[test]
fn browsers_and_other_paths_are_refused_before_any_key_work() {
    let mac = mac(Duration::from_secs(5));
    let port = mac.port().unwrap();
    let mut request = format!("ws://127.0.0.1:{port}/").into_client_request().unwrap();
    request.headers_mut().insert(header::ORIGIN, "https://evil.example".parse().unwrap());
    match tungstenite::connect(request) {
        Err(WsError::Http(response)) => assert_eq!(response.status(), StatusCode::FORBIDDEN),
        other => panic!("expected 403, got {:?}", other.map(|_| ())),
    }
    // What the iOS WebSocket sends on its own: the address it dialed.
    let mut native = format!("ws://127.0.0.1:{port}/").into_client_request().unwrap();
    native.headers_mut().insert(header::ORIGIN, format!("http://127.0.0.1:{port}").parse().unwrap());
    assert!(tungstenite::connect(native).is_ok());
    match tungstenite::connect(format!("ws://127.0.0.1:{port}/rpc")) {
        Err(WsError::Http(response)) => assert_eq!(response.status(), StatusCode::NOT_FOUND),
        other => panic!("expected 404, got {:?}", other.map(|_| ())),
    }
}

#[test]
fn a_silent_phone_holds_no_slot_past_the_deadline() {
    let mac = mac(Duration::from_millis(300));
    let started = Instant::now();
    let mut socket = open(mac.port().unwrap());
    let closed = matches!(socket.read(), Ok(Message::Close(_)) | Err(_));
    assert!(closed);
    assert!(started.elapsed() < Duration::from_secs(3));
    wait_until(|| mac.state.connections.load(Ordering::SeqCst) == 0);
}

#[test]
fn phones_that_have_not_signed_in_never_take_the_daemons_slots() {
    let mac = mac(Duration::from_secs(5));
    let port = mac.port().unwrap();
    let offer = mac.offer();
    let key = DeviceKey::generate(&mut OsRng);
    let mut phone = pair(&mac, &offer, &key).unwrap();
    assert!(phone.handshake().get("result").is_some());
    assert_eq!(mac.state.connections.load(Ordering::SeqCst), 1, "a signed-in phone is a daemon connection");

    // Strangers on the Wi-Fi holding sockets open fill only their own cap.
    let idle: Vec<TcpStream> = (0..MAX_SIGNING_IN).map(|_| TcpStream::connect(("127.0.0.1", port)).unwrap()).collect();
    match tungstenite::connect(format!("ws://127.0.0.1:{port}/")) {
        Err(WsError::Http(response)) => assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE),
        // The 503 went out and the socket closed with the request unread.
        Err(WsError::Io(error)) if error.kind() == ErrorKind::ConnectionReset => {}
        other => panic!("expected 503, got {:?}", other.map(|_| ())),
    }
    assert_eq!(mac.state.connections.load(Ordering::SeqCst), 1, "the desktop's slots are untouched");
    assert!(admit_state(&mac.state), "the desktop app still gets in");
    mac.state.connections.fetch_sub(1, Ordering::SeqCst);
    drop(idle);
}

#[test]
fn an_oversized_hello_is_refused() {
    let mac = mac(Duration::from_secs(5));
    let mut socket = open(mac.port().unwrap());
    drop(socket.send(Message::text("x".repeat(SIGN_IN_MESSAGE_LIMIT + 1))));
    assert!(matches!(socket.read(), Ok(Message::Close(_)) | Err(_)));
}

#[test]
fn five_failed_sign_ins_shut_the_address_out() {
    let mac = mac(Duration::from_secs(5));
    let port = mac.port().unwrap();
    let offer = mac.offer();
    let key = DeviceKey::generate(&mut OsRng);
    drop(pair(&mac, &offer, &key).unwrap());
    for _ in 0..5 {
        let mut socket = open(port);
        socket.send(Message::text("not a hello")).unwrap();
        assert!(matches!(socket.read(), Ok(Message::Close(_)) | Err(_)));
    }
    wait_until(|| !mac.core.phone_link.allows(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    // Told so, sealed, so the phone waits rather than reading it as a Mac it
    // cannot reach; and not checked, so even the right key does not get in.
    assert_eq!(again(&mac, &offer, &key).err(), Some(RejectCode::Throttled));
    assert_eq!(again(&mac, &offer, &key).err(), Some(RejectCode::Throttled));
}

#[test]
fn only_the_dialed_address_passes_as_an_origin() {
    assert!(origin_allowed(None, Some("192.168.1.4:4319")));
    assert!(origin_allowed(Some("http://192.168.1.4:4319"), Some("192.168.1.4:4319")));
    assert!(origin_allowed(Some("HTTP://Mac-Studio.local:4319"), Some("mac-studio.local:4319")));
    assert!(origin_allowed(Some("http://[fd7a::1]:4319"), Some("[fd7a::1]:4319")));
    for (origin, host) in [
        ("https://evil.example", "192.168.1.4:4319"),
        ("http://192.168.1.50", "192.168.1.4:4319"),
        // DNS rebinding: the page's own public name, resolved to this Mac.
        ("http://rebind.example:4319", "rebind.example:4319"),
        ("http://.local:4319", ".local:4319"),
        ("https://192.168.1.4:4319", "192.168.1.4:4319"),
        ("null", "192.168.1.4:4319"),
    ] {
        assert!(!origin_allowed(Some(origin), Some(host)), "{origin} for {host}");
    }
    assert!(!origin_allowed(Some("http://192.168.1.4:4319"), None));
}

#[test]
fn the_allowlists_leave_management_out() {
    for method in PHONE_METHODS {
        for refused in ["phone", "companion", "slack", "account", "keys", "sync", "settings", "config"] {
            assert_ne!(method.domain(), refused, "{}", method.as_str());
        }
    }
    for needed in [
        MethodName::GetAppStateDelta,
        MethodName::GetSessionForest,
        MethodName::GetSessionHistory,
        MethodName::ResolveChatSettings,
        MethodName::CreateConfiguredChatSession,
        MethodName::UpdateChatModel,
        MethodName::UpdateChatOptions,
        MethodName::UpdateChatTools,
        MethodName::GetContextWindows,
        MethodName::ListChatAgents,
        MethodName::ListSlashCommands,
        MethodName::ListWorkspaceFiles,
        MethodName::RunShellCommand,
        MethodName::SaveChatUpload,
        MethodName::SuggestCompletion,
        MethodName::VoiceStart,
        MethodName::VoiceAppend,
        MethodName::DeliverQueuedInput,
        MethodName::ForkSession,
        MethodName::ArrangeChats,
        MethodName::RenameChat,
        MethodName::ArchiveChat,
        MethodName::UnarchiveChat,
        MethodName::SearchSessionEntries,
        MethodName::SearchChats,
        MethodName::ActivateSessionEntry,
        MethodName::CreateAsideChat,
        MethodName::AddTrailMember,
        MethodName::LearnFromChat,
        MethodName::ReviewMemoryRecords,
        MethodName::GetLearningState,
        MethodName::RunLearning,
        MethodName::SessionChanges,
        MethodName::WorkspaceSourceControl,
        MethodName::WorkspaceFileDiff,
        MethodName::CommitSessionChanges,
        MethodName::PushSessionBranch,
        MethodName::GithubOpenPullRequest,
        MethodName::GithubPrepareAct,
        MethodName::GithubAct,
    ] {
        assert!(PHONE_METHODS.contains(&needed), "{}", needed.as_str());
    }
    // The router and the learning schedule are the Mac's settings; a phone reads and runs learning only.
    for refused in [
        MethodName::UpdateRouterPreferences,
        MethodName::RollbackRoutingPolicy,
        MethodName::UpdateLearningSchedule,
        MethodName::RegisterLearningTrigger,
        MethodName::EnableLearningTrigger,
        MethodName::DissolveTrail,
    ] {
        assert!(!PHONE_METHODS.contains(&refused), "{}", refused.as_str());
    }
    // Dictation uses the Mac's voice setup; a phone never changes it or its keys.
    for refused in [
        MethodName::VoiceConfigSet,
        MethodName::VoiceCloudKeySet,
        MethodName::VoiceLocalSetup,
        MethodName::VoiceLocalRemove,
        MethodName::SaveSuggestionSettings,
    ] {
        assert!(!PHONE_METHODS.contains(&refused), "{}", refused.as_str());
    }
    // A phone changes one chat's own settings; it never writes the Mac's defaults.
    for refused in [
        MethodName::SaveAppPreferences,
        MethodName::SaveChatDefaults,
        MethodName::GetConfigState,
        MethodName::SaveAgentConfig,
    ] {
        assert!(!PHONE_METHODS.contains(&refused), "{}", refused.as_str());
    }
    let names: Vec<&str> = PHONE_NOTIFICATIONS.iter().map(|name| name.as_str()).collect();
    for name in [
        "agent-event",
        "state-changed",
        "terminal-frame",
        "attention/changed",
        "voice-transcript",
        "sessions/chat_layout_changed",
        "trails/changed",
        "stream-lagged",
        "github/session_prs_changed",
    ] {
        assert!(names.contains(&name), "{name}");
    }
    assert!(!names.contains(&"notes/page_changed"));
}

#[test]
fn a_phone_reads_the_app_screens_and_runs_workflows_but_never_writes_them() {
    // Workflows: list, run and turn on or off. Auth: only a provider's sign-in terminal.
    let allowed_workflows = [
        MethodName::ListWorkflows,
        MethodName::ListWorkflowRuns,
        MethodName::RunWorkflow,
        MethodName::SetWorkflowEnabled,
        MethodName::CancelWorkflowRun,
    ];
    let allowed_auth = [MethodName::StartProviderLogin, MethodName::CancelProviderLogin];
    for method in PHONE_METHODS {
        match method.domain() {
            "workflows" => assert!(allowed_workflows.contains(method), "{}", method.as_str()),
            "auth" => assert!(allowed_auth.contains(method), "{}", method.as_str()),
            "marketplace" => assert_eq!(*method, MethodName::MarketplaceCatalog, "{}", method.as_str()),
            _ => {}
        }
    }
    for refused in [
        MethodName::SaveWorkflow,
        MethodName::ApproveWorkflow,
        MethodName::DeleteWorkflow,
        MethodName::ShareWorkflow,
        MethodName::AlwaysAllowTool,
        MethodName::WriteWorkflowSettings,
        MethodName::MarketplaceAction,
        MethodName::DeleteNote,
        MethodName::SetMemoryInjection,
        MethodName::AddTasteRule,
    ] {
        assert!(!PHONE_METHODS.contains(&refused), "{}", refused.as_str());
    }
    for needed in [
        MethodName::ListNotes,
        MethodName::EditPage,
        MethodName::UsageSummary,
        MethodName::LimitRecoveryStatus,
        MethodName::CloneWorkspaceRepo,
        MethodName::GithubSidebarPrs,
        MethodName::ReadTrail,
        MethodName::MarketplaceCatalog,
        MethodName::ListMemoryRecords,
        MethodName::SetTasteRuleState,
        MethodName::RunWorkflow,
        MethodName::StartProviderLogin,
    ] {
        assert!(PHONE_METHODS.contains(&needed), "{}", needed.as_str());
    }
}

#[test]
fn an_idle_supervisor_answers_a_change_and_the_daemon_stopping_at_once() {
    let mut mac = mac(Duration::from_secs(5));
    phone_link::save_settings(&mac.core, &PhoneLinkSettings { enabled: false, port: 0 }).unwrap();
    wait_until(|| mac.port().is_none());
    // Off, so it now waits for the recheck. Neither of these does.
    let asked = Instant::now();
    phone_link::save_settings(&mac.core, &PhoneLinkSettings { enabled: true, port: 0 }).unwrap();
    wait_until(|| mac.port().is_some());
    phone_link::save_settings(&mac.core, &PhoneLinkSettings { enabled: false, port: 0 }).unwrap();
    wait_until(|| mac.port().is_none());
    mac.state.shutting_down.request();
    mac.core.phone_link.wake_supervisor();
    mac.supervisor.take().unwrap().join().unwrap();
    assert!(asked.elapsed() < RECHECK, "waited out a recheck: {:?}", asked.elapsed());
}

#[test]
fn a_phone_sends_only_the_parameters_it_may() {
    let act = |action: Value| Some(json!({ "workspaceId": "w", "action": action }));
    for allowed in [
        json!({"kind": "merge", "number": 1, "strategy": "squash"}),
        json!({"kind": "ready", "number": 1}),
        json!({"kind": "rerun", "number": 1}),
        json!({"kind": "setState", "number": 1, "operation": "close", "target": "pullRequest"}),
    ] {
        assert!(phone_may_send(MethodName::GithubPrepareAct, act(allowed.clone()).as_ref()), "{allowed}");
    }
    for refused in [
        json!({"kind": "comment", "number": 1, "body": "x", "target": "pullRequest"}),
        json!({"kind": "review", "number": 1, "body": "x", "event": "approve"}),
        json!({"kind": "label", "number": 1, "label": "x", "operation": "add", "target": "pullRequest"}),
        json!({"kind": "setState", "number": 1, "operation": "close", "target": "issue"}),
        json!({"kind": "restoreBranch", "number": 1, "branch": "x"}),
        json!({"number": 1}),
    ] {
        assert!(!phone_may_send(MethodName::GithubPrepareAct, act(refused.clone()).as_ref()), "{refused}");
    }
    assert!(!phone_may_send(MethodName::GithubPrepareAct, None));
    let clone = |params: Value| phone_may_send(MethodName::CloneWorkspaceRepo, Some(&params));
    assert!(clone(json!({"url": "https://github.com/o/r"})));
    assert!(clone(json!({"url": "https://github.com/o/r", "destination": null})));
    assert!(!clone(json!({"url": "https://github.com/o/r", "destination": "/etc"})));
    let edit = |params: Value| phone_may_send(MethodName::EditPage, Some(&params));
    assert!(edit(json!({"id": "n", "text": "x"})));
    assert!(edit(json!({"id": "n", "text": "x", "allowDeletingChildren": false})));
    assert!(!edit(json!({"id": "n", "text": "x", "allowDeletingChildren": true})));
    assert!(phone_may_send(MethodName::ListSessions, None));
}
