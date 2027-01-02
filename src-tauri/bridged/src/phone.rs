//! The phone listener: the Bridge phone app reaching this daemon on the local
//! network. Off until the person turns it on in Settings > iPhone; a
//! supervisor binds and unbinds it as the setting changes.
//!
//! A phone connection is a WebSocket. Before anything else it must, within
//! the handshake deadline from TCP accept:
//!
//! 1. send `e2ee_hello` and receive `e2ee_ready` (`bridge_phone_link`), which
//!    keys the sealed channel to this Mac's pinned host key;
//! 2. sign in, sealed, with its pairing ticket or its device key.
//!
//! After that it is an ordinary connection through
//! [`handle_connection`], with [`Principal::Phone`]: every JSON-RPC line is
//! one sealed binary message, the token is not asked for, and only
//! [`PHONE_METHODS`] and [`PHONE_NOTIFICATIONS`] pass. Revoking the phone,
//! resetting pairing or turning the link off closes it within one poll.
//!
//! An address that failed sign-in too often still gets the key agreement, so
//! its sign-in can be answered with a sealed `throttled` the phone can trust:
//! told plainly, it waits instead of reading the refusal as a Mac it cannot
//! reach. The sign-in itself is not checked while the address is shut out.
//!
//! What this module refuses before any key agreement: a request a web page
//! made (see [`origin_allowed`]), a path other than `/`, and anything past
//! [`MAX_SIGNING_IN`] phones that have not signed in yet (503). Those have a
//! cap of their own: until a phone signs in it never holds one of the
//! daemon's connection slots, so strangers on the network cannot lock the
//! desktop app out.

use crate::remote::{refuse_overloaded, wait_for_message, DeadlineStream, CLOSE_FRAME_TIMEOUT, POLL_INTERVAL, READ_HOLD};
use crate::server::{
    admit_state, handle_connection, overloaded_response, reserve_slot, Frame, FrameSink, FrameSource, Principal,
};
use crate::{DaemonState, EventHub, MAX_FRAME_BYTES};
use bridge_core::phone_link::{self, SignInError};
use bridge_core::BridgeCore;
use bridge_phone_link::{
    respond, AuthReply, AuthRequest, Opener, PayloadKind, RejectCode, Sealer, MAX_HANDSHAKE_TEXT_BYTES, MIN_FRAME_LEN,
    MIN_PHONE_API_VERSION, PHONE_API_VERSION,
};
use bridge_protocol::{MethodName, NotificationName};
use rand_core::OsRng;
use std::io::ErrorKind;
use std::net::{IpAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::{header, StatusCode};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error as WsError, Message, WebSocket};

/// What a phone may call: read chats, start and answer them, approve, change
/// one chat's own model, options and tools, and drive the Mac's terminals.
/// Its composer may list a chat's commands and files, run a `!` command in
/// the chat's folder, ask for a suggestion, dictate through the Mac's voice
/// provider, and hand over a file for the uploads folder. It may fork a chat
/// at a message. It may manage a chat: pin, rename, archive, end, search,
/// branch, open a side chat, put it on a trail, learn from it and review what
/// was learned, and read and run the learning router. It may read a chat's
/// changes and diffs, commit, push and open or attach a pull request for it,
/// and act on that pull request as [`phone_may_send`] allows. Outside a chat
/// it may read, write and capture notes, read usage and provider limits and
/// resume or cancel a chat's limit recovery, clone a repository as a project,
/// list pull requests and trails, browse the marketplace without installing,
/// review memories and taste rules, list, run and turn workflows on or off,
/// and start or cancel a provider's sign-in terminal. Never the Mac's
/// defaults, settings, accounts, keys, sync, pairing, a marketplace install or
/// any other workflow management (edit, approve, share, delete), never the
/// router's preferences, and never the voice setup or its keys. Widening this
/// list is a security change.
pub(crate) const PHONE_METHODS: &[MethodName] = &[
    MethodName::Health,
    MethodName::GetAppState,
    MethodName::GetAppStateDelta,
    MethodName::ListSessions,
    MethodName::GetSession,
    MethodName::GetSessionForest,
    MethodName::GetSessionForestDigest,
    MethodName::GetEarlierEntries,
    MethodName::GetSessionHistory,
    MethodName::ReplaySessionEvents,
    MethodName::ResolveChatSettings,
    MethodName::CreateConfiguredChatSession,
    MethodName::GetChatSettings,
    MethodName::ListChatAgents,
    MethodName::UpdateChatModel,
    MethodName::UpdateChatOptions,
    MethodName::GetChatTools,
    MethodName::UpdateChatTools,
    MethodName::GetContextWindows,
    MethodName::RefreshModelCatalogs,
    MethodName::GithubSessionPrs,
    MethodName::GithubAttachPr,
    MethodName::GithubPullRequest,
    MethodName::GithubMergeConfig,
    MethodName::GithubPrepareAct,
    MethodName::GithubAct,
    MethodName::GithubPrepareOpenPullRequest,
    MethodName::GithubOpenPullRequest,
    MethodName::WorkspaceSourceControl,
    MethodName::WorkspaceFileDiff,
    MethodName::SessionChanges,
    MethodName::SessionCheckoutDivergence,
    MethodName::CommitSessionChanges,
    MethodName::PreparePushSessionBranch,
    MethodName::PushSessionBranch,
    MethodName::ListWorkspaceBranches,
    MethodName::CheckoutWorkspaceBranch,
    MethodName::StopSession,
    MethodName::ForkSession,
    MethodName::SubmitInput,
    MethodName::SendTurn,
    MethodName::InterruptTurn,
    MethodName::DeliverQueuedInput,
    MethodName::ListSlashCommands,
    MethodName::ResolveSlashCommand,
    MethodName::ListWorkspaceFiles,
    MethodName::RunShellCommand,
    MethodName::StopShellCommand,
    MethodName::SaveChatUpload,
    MethodName::GetSuggestionSettings,
    MethodName::SuggestCompletion,
    MethodName::VoiceCapabilities,
    MethodName::VoiceConfigGet,
    MethodName::VoiceStart,
    MethodName::VoiceAppend,
    MethodName::VoiceStop,
    MethodName::VoiceCancel,
    MethodName::ResolveApproval,
    MethodName::ResolveQuestion,
    MethodName::ListAttention,
    MethodName::MarkAttentionSeen,
    MethodName::UnreadSummary,
    MethodName::ListTerminals,
    MethodName::CreateTerminal,
    MethodName::OpenTerminal,
    MethodName::WriteTerminal,
    MethodName::ResizeTerminal,
    MethodName::CloseTerminal,
    MethodName::GetTerminalSnapshot,
    MethodName::GetChatLayout,
    MethodName::ArrangeChats,
    MethodName::RenameChat,
    MethodName::ArchiveChat,
    MethodName::ListArchivedChats,
    MethodName::UnarchiveChat,
    MethodName::SearchSessionEntries,
    MethodName::SearchChats,
    MethodName::ActivateSessionEntry,
    MethodName::CreateAsideChat,
    MethodName::ListTrails,
    MethodName::CreateTrail,
    MethodName::AddTrailMember,
    MethodName::LearnFromChat,
    MethodName::GetChatLearning,
    MethodName::ReviewMemoryRecords,
    MethodName::DeleteMemoryRecord,
    MethodName::GetPacketAudit,
    MethodName::GetLearningState,
    MethodName::RunLearning,
    MethodName::ApproveLearningRun,
    MethodName::CancelLearningRun,
    MethodName::ListNotes,
    MethodName::ReadPage,
    MethodName::CreatePage,
    MethodName::EditPage,
    MethodName::CaptureNote,
    MethodName::UsageSummary,
    MethodName::GetProviderUsageOverviews,
    MethodName::LimitRecoveryStatus,
    MethodName::ResumeLimitRecovery,
    MethodName::CancelLimitRecovery,
    MethodName::CloneWorkspaceRepo,
    MethodName::SearchGithubRepos,
    MethodName::GithubSidebarPrs,
    MethodName::ReadTrail,
    MethodName::MarketplaceCatalog,
    MethodName::ListMemoryRecords,
    MethodName::ApproveMemoryRecord,
    MethodName::RejectMemoryRecord,
    MethodName::ListTasteRules,
    MethodName::SetTasteRuleState,
    MethodName::ListWorkflows,
    MethodName::ListWorkflowRuns,
    MethodName::RunWorkflow,
    MethodName::SetWorkflowEnabled,
    MethodName::CancelWorkflowRun,
    MethodName::StartProviderLogin,
    MethodName::CancelProviderLogin,
];

/// What a phone hears: chat and terminal streams, refetch hints for state,
/// attention, pinned chats, trails, learning runs and a chat's pull requests,
/// dictated words, and the lag marker.
pub(crate) const PHONE_NOTIFICATIONS: &[NotificationName] = &[
    NotificationName::AgentEvent,
    NotificationName::StateChanged,
    NotificationName::SessionOutput,
    NotificationName::SessionStartup,
    NotificationName::TerminalFrame,
    NotificationName::TerminalExited,
    NotificationName::AttentionChanged,
    NotificationName::VoiceTranscript,
    NotificationName::ChatLayoutChanged,
    NotificationName::TrailsChanged,
    NotificationName::LearningJobChanged,
    NotificationName::GithubSessionPrsChanged,
    NotificationName::StreamLagged,
];

/// The GitHub actions a phone may prepare: merge a pull request, mark it
/// ready, re-run its failed checks, and close or reopen it. Never a comment,
/// review, reply, label, branch restore or resolved thread, and never one on
/// an issue. A phone clones only into the Mac's own projects folder, never a
/// path it names, and its note edits never delete the pages under a note.
/// Every other method's parameters pass as they are.
pub(crate) fn phone_may_send(method: MethodName, params: Option<&serde_json::Value>) -> bool {
    let set = |field: &str| params.and_then(|params| params.get(field)).is_some_and(|value| !value.is_null());
    match method {
        MethodName::CloneWorkspaceRepo => return !set("destination"),
        MethodName::EditPage => {
            return params.and_then(|params| params.get("allowDeletingChildren")).and_then(serde_json::Value::as_bool)
                != Some(true)
        }
        MethodName::GithubPrepareAct => {}
        _ => return true,
    }
    let Some(action) = params.and_then(|params| params.get("action")) else {
        return false;
    };
    match action.get("kind").and_then(serde_json::Value::as_str) {
        Some("merge" | "ready" | "rerun") => true,
        Some("setState") => action.get("target").and_then(serde_json::Value::as_str) == Some("pullRequest"),
        _ => false,
    }
}

/// Phones connected but not yet signed in. Counted apart from the daemon's
/// own connection cap; a phone takes one of those slots only once it has
/// signed in.
pub(crate) const MAX_SIGNING_IN: usize = 8;

/// While listening, how often the accept loop looks for new phones.
const ACCEPT_POLL: Duration = Duration::from_millis(50);
/// The setting is reread this often even without a change signal, and a
/// failed bind is retried this often.
pub(crate) const RECHECK: Duration = Duration::from_secs(5);

/// The addresses to listen on, read again every recheck.
pub(crate) type Addresses = Arc<dyn Fn() -> Vec<IpAddr> + Send + Sync>;

/// What a pairing offer names: this Mac's private and Tailscale addresses.
/// Never `0.0.0.0`, so a hotel or other public network the Mac joins cannot
/// reach the throttle or the sign-in cap.
pub(crate) fn advertised() -> Addresses {
    Arc::new(phone_link::listen_addresses)
}

/// The listener while it runs: one socket per address, all on one port.
struct Bound {
    /// The port the setting asked for when this was bound.
    asked: u16,
    port: u16,
    sockets: Vec<(IpAddr, TcpListener)>,
}

/// Run until the daemon shuts down: keep the listener bound on `addresses`
/// exactly while the setting says so, follow the addresses as the network
/// changes, and serve phones from it.
pub(crate) fn supervise(core: Arc<BridgeCore>, state: Arc<DaemonState>, events: EventHub, addresses: Addresses, recheck: Duration) {
    core.phone_link.mark_supervised();
    let mut bound: Option<Bound> = None;
    let signing_in = Arc::new(AtomicUsize::new(0));
    let mut recheck_at = Instant::now();
    let mut changed = true;
    while !state.shutting_down.is_requested() {
        if changed || Instant::now() >= recheck_at {
            recheck_at = Instant::now() + recheck;
            let wanted = match phone_link::settings(&core) {
                Ok(settings) => settings.enabled.then_some(settings.port),
                Err(error) => {
                    core.phone_link.report(None, Some(error.to_string()));
                    None
                }
            };
            match wanted {
                None => {
                    if bound.take().is_some() {
                        core.phone_link.report(None, None);
                    }
                }
                Some(port) => {
                    let report = follow(&core, &mut bound, port, addresses());
                    core.phone_link.report(report.as_ref().ok().copied(), report.err());
                }
            }
        }
        changed = match &bound {
            Some(listening) if !listening.sockets.is_empty() => {
                for (_, listener) in &listening.sockets {
                    accept_ready(&core, &state, &events, &signing_in, listener);
                }
                core.phone_link.wait_for_change(ACCEPT_POLL)
            }
            // Nothing to accept from: a change or the daemon stopping wakes it.
            _ => core.phone_link.wait_for_change(recheck_at.saturating_duration_since(Instant::now())),
        };
    }
    core.phone_link.report(None, None);
}

/// Bring `bound` in line with the setting's `port` and the Mac's current
/// `addresses`. A new address joins on the port already in use and a gone
/// one is dropped, so phones keep the port they paired with. `Ok` is the
/// port listening.
fn follow(core: &BridgeCore, bound: &mut Option<Bound>, port: u16, addresses: Vec<IpAddr>) -> Result<u16, String> {
    if addresses.is_empty() {
        *bound = None;
        return Err("This Mac has no address a phone on your network can reach. Connect to Wi-Fi or Tailscale.".into());
    }
    match bound {
        Some(listening) if listening.asked == port && !listening.sockets.is_empty() => {
            listening.sockets.retain(|(address, _)| addresses.contains(address));
            for address in addresses {
                if !listening.sockets.iter().any(|(bound, _)| *bound == address) {
                    // One that will not bind now is tried again next recheck.
                    if let Ok(listener) = listen(address, listening.port) {
                        listening.sockets.push((address, listener));
                    }
                }
            }
            if listening.sockets.is_empty() {
                *bound = None;
                return Err(format!("Bridge could not listen for phones on port {port}."));
            }
            Ok(listening.port)
        }
        _ => {
            *bound = None;
            let fresh = bind(core, &addresses, port)?;
            let listening = fresh.port;
            *bound = Some(fresh);
            Ok(listening)
        }
    }
}

fn listen(address: IpAddr, port: u16) -> std::io::Result<TcpListener> {
    let listener = TcpListener::bind((address, port))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

/// Bind `port` on the first address, then the rest on the port it got. A
/// busy port moves only while no phone is paired: a paired phone knows the
/// Mac by its port, so moving would lose it without a word.
fn bind(core: &BridgeCore, addresses: &[IpAddr], port: u16) -> Result<Bound, String> {
    // A key file that is wrong keeps the listener off rather than letting
    // phones in under a key nobody paired with.
    phone_link::host_key(core).map_err(|error| error.to_string())?;
    let Some((first, rest)) = addresses.split_first() else {
        return Err("This Mac has no address a phone on your network can reach.".into());
    };
    let could_not = |error: std::io::Error| format!("Bridge could not listen for phones: {error}");
    let (asked, listener) = match listen(*first, port) {
        Ok(listener) => (port, listener),
        Err(error) if error.kind() == ErrorKind::AddrInUse && port != 0 => {
            if phone_link::has_paired_phones(core).unwrap_or(true) {
                return Err(format!(
                    "Port {port} is in use by another app, so your paired phones can't reach this Mac. \
                     Quit that app, or reset pairing to move to a free port."
                ));
            }
            let listener = listen(*first, 0).map_err(could_not)?;
            let moved = listener.local_addr().map_err(could_not)?.port();
            // Saved, so the next start binds the same port and phones paired
            // from now on keep finding it. Not saved: stay on this one
            // anyway, rather than moving again every recheck.
            let asked = if phone_link::keep_port(core, port, moved).is_ok() { moved } else { port };
            (asked, listener)
        }
        Err(error) => return Err(format!("Bridge could not listen for phones on port {port}: {error}")),
    };
    let actual = listener.local_addr().map_err(could_not)?.port();
    let mut sockets = vec![(*first, listener)];
    for address in rest {
        // One that will not bind now is tried again next recheck.
        if let Ok(listener) = listen(*address, actual) {
            sockets.push((*address, listener));
        }
    }
    Ok(Bound { asked, port: actual, sockets })
}

fn accept_ready(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &EventHub,
    signing_in: &Arc<AtomicUsize>,
    listener: &TcpListener,
) {
    loop {
        match listener.accept() {
            Ok((stream, peer)) => admit(core, state, events, signing_in, stream, peer.ip()),
            // WouldBlock: nobody waiting. Anything else (out of descriptors)
            // is retried on the next poll.
            Err(_) => return,
        }
    }
}

fn admit(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &EventHub,
    signing_in: &Arc<AtomicUsize>,
    stream: TcpStream,
    peer: IpAddr,
) {
    if stream.set_nonblocking(false).is_err() {
        return;
    }
    if !reserve_slot(signing_in, MAX_SIGNING_IN) {
        refuse_overloaded(stream);
        return;
    }
    let pending = Slot(signing_in.clone());
    let accepted_at = Instant::now();
    let (core, state, events) = (core.clone(), state.clone(), events.clone());
    let spawned = std::thread::Builder::new().name("bridged-phone".into()).spawn(move || {
        drop(serve(&core, &state, &events, stream, peer, accepted_at, pending));
    });
    // Out of threads: the closure, and the slot with it, is already dropped.
    drop(spawned);
}

/// A reserved place in a connection count, given back when dropped.
struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Why a phone did not get in: its own doing, which counts against its
/// address; an address already shut out, which is told so and not counted
/// again; or a fault on this Mac, which does not count.
enum Fault {
    Peer,
    Throttled,
    Mac,
}

fn serve(
    core: &Arc<BridgeCore>,
    state: &Arc<DaemonState>,
    events: &EventHub,
    stream: TcpStream,
    peer: IpAddr,
    accepted_at: Instant,
    signing_in: Slot,
) -> std::io::Result<()> {
    // One budget from accept covers the upgrade, the key agreement, sign-in
    // and the JSON-RPC handshake, so a peer cannot stretch any of them by
    // dripping bytes.
    let deadline = accepted_at + state.handshake_timeout;
    let control = stream.try_clone()?;
    let closed = Arc::new(AtomicBool::new(false));
    let initial_write_timeout = state.write_timeout().min(POLL_INTERVAL).max(Duration::from_millis(1));
    stream.set_write_timeout(Some(initial_write_timeout))?;
    let stream = DeadlineStream {
        stream,
        read_deadline: Some(deadline),
        write_deadline: Some(deadline),
        current_write_timeout: initial_write_timeout,
        closed: closed.clone(),
        state: state.clone(),
    };
    let Some(mut socket) = upgrade(stream) else {
        core.phone_link.sign_in_failed(peer);
        return Ok(());
    };
    // Read before signing in: a revocation that lands between the sign-in
    // and the first poll still moves the epoch past this.
    let seen = core.phone_link.epoch();
    let (device_id, mut sealer, opener) = match sign_in(core, &mut socket, peer) {
        Ok(signed) => signed,
        Err(fault) => {
            if matches!(fault, Fault::Peer) {
                core.phone_link.sign_in_failed(peer);
            }
            socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
            drop(socket.close(None));
            drop(socket.flush());
            return Ok(());
        }
    };
    phone_link::signed_in(core, peer);
    // Signed in: from here it is one of the daemon's connections, and counts
    // against its cap like any other.
    drop(signing_in);
    if !admit_state(state) {
        refuse_signed_in_overloaded(&mut socket, &mut sealer);
        return Ok(());
    }
    let _daemon_slot = DaemonSlot(state.clone());
    socket.set_config(signed_in_config);
    socket.get_mut().read_deadline = None;
    socket.get_mut().write_deadline = None;
    socket.get_ref().stream.set_read_timeout(Some(READ_HOLD))?;
    let _connected = core.phone_link.connect(&device_id);
    let link = Arc::new(PhoneLink { wire: Mutex::new(Wire { socket, sealer }), control, closed });
    let source = PhoneSource { link: link.clone(), opener, deadline, core: core.clone(), state: state.clone(), device_id, seen, drained: false };
    handle_connection(core, state, events, source, link, Principal::Phone)
}

/// The daemon slot a signed-in phone holds, given back when it goes.
struct DaemonSlot(Arc<DaemonState>);

impl Drop for DaemonSlot {
    fn drop(&mut self) {
        self.0.release_connection();
    }
}

/// Signed in, but the daemon is at its connection cap: the same `overloaded`
/// error the Unix socket answers, sealed, then close. The phone retries.
fn refuse_signed_in_overloaded(socket: &mut WebSocket<DeadlineStream>, sealer: &mut Sealer) {
    if let Ok(frame) = serde_json::to_vec(&overloaded_response()) {
        if let Ok(sealed) = sealer.seal(PayloadKind::Text, &frame) {
            drop(socket.send(Message::binary(sealed)));
        }
    }
    socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
    drop(socket.close(None));
    drop(socket.flush());
}

/// Until a phone signs in, no message may be bigger than the hello or the
/// sign-in, so a stranger cannot make the Mac buffer a large one.
const SIGN_IN_MESSAGE_LIMIT: usize = 8 * 1024;

/// After sign-in: the daemon's JSON-RPC frame cap plus the frame overhead.
fn signed_in_config(config: &mut WebSocketConfig) {
    let limit = MAX_FRAME_BYTES + MIN_FRAME_LEN;
    *config = config.max_message_size(Some(limit)).max_frame_size(Some(limit));
}

fn upgrade(stream: DeadlineStream) -> Option<WebSocket<DeadlineStream>> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(SIGN_IN_MESSAGE_LIMIT))
        .max_frame_size(Some(SIGN_IN_MESSAGE_LIMIT));
    let check = |request: &Request, response: Response| -> Result<Response, ErrorResponse> {
        let refuse = |status: StatusCode, reason: String| {
            let mut refusal = ErrorResponse::new(Some(reason));
            *refusal.status_mut() = status;
            Err(refusal)
        };
        if request.uri().path() != "/" {
            return refuse(StatusCode::NOT_FOUND, "not found".into());
        }
        let origin = request.headers().get(header::ORIGIN).map(|value| value.to_str().unwrap_or("?"));
        let host = request.headers().get(header::HOST).and_then(|value| value.to_str().ok());
        if !origin_allowed(origin, host) {
            return refuse(StatusCode::FORBIDDEN, "this listener is for Bridge for iPhone".into());
        }
        Ok(response)
    };
    tungstenite::accept_hdr_with_config(stream, check, Some(config)).ok()
}

/// No `Origin`, or the one the iOS WebSocket sends by itself: the address it
/// dialed, as `http://<Host>`, where that host is an IP literal or a `.local`
/// name. A web page elsewhere sends its own origin, which never equals this
/// Host; a page reaching the listener through DNS rebinding sends a public
/// name, which is neither. Sign-in is the real gate; this keeps browsers off
/// the key agreement entirely.
fn origin_allowed(origin: Option<&str>, host: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    let Some(host) = host else { return false };
    let host = host.trim().to_ascii_lowercase();
    if origin.trim().to_ascii_lowercase() != format!("http://{host}") {
        return false;
    }
    let name = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split_once(']').map(|(name, _)| name),
        None => Some(host.rsplit_once(':').map_or(host.as_str(), |(name, _)| name)),
    };
    name.is_some_and(|name| name.parse::<IpAddr>().is_ok() || (name.ends_with(".local") && name.len() > ".local".len()))
}

/// Key agreement, then the sealed sign-in. `Ok` carries the device id and
/// the two halves of the session.
fn sign_in(core: &BridgeCore, socket: &mut WebSocket<DeadlineStream>, peer: IpAddr) -> Result<(String, Sealer, Opener), Fault> {
    let hello = match socket.read() {
        Ok(Message::Text(text)) if text.len() <= MAX_HANDSHAKE_TEXT_BYTES => text,
        _ => return Err(Fault::Peer),
    };
    let host = phone_link::host_key(core).map_err(|_| Fault::Mac)?;
    let (ready, mut session) = respond(&mut OsRng, &host, hello.as_str()).map_err(|_| Fault::Peer)?;
    socket.send(Message::text(ready)).map_err(|_| Fault::Peer)?;
    let frame = match socket.read() {
        Ok(Message::Binary(frame)) => frame,
        _ => return Err(Fault::Peer),
    };
    let request = match session.open(&frame) {
        Ok((PayloadKind::Text, payload)) => {
            let text = std::str::from_utf8(&payload).map_err(|_| Fault::Peer)?;
            AuthRequest::parse(text).map_err(|_| Fault::Peer)?
        }
        _ => return Err(Fault::Peer),
    };
    let transcript_hash = *session.transcript_hash();
    // Checked here rather than at accept, so a block that began while this
    // phone was mid-handshake still applies.
    let verdict = if core.phone_link.allows(peer) {
        phone_link::sign_in(core, &request, &transcript_hash)
    } else {
        Err(SignInError::Rejected(RejectCode::Throttled))
    };
    let (reply, outcome) = match verdict {
        Ok(device_id) => (
            AuthReply::Authenticated {
                device_id: device_id.clone(),
                protocol_version: PHONE_API_VERSION,
                min_phone_version: MIN_PHONE_API_VERSION,
            },
            Ok(device_id),
        ),
        Err(SignInError::Rejected(RejectCode::Throttled)) => (AuthReply::Rejected(RejectCode::Throttled), Err(Fault::Throttled)),
        Err(SignInError::Rejected(code)) => (AuthReply::Rejected(code), Err(Fault::Peer)),
        Err(SignInError::Failed(error)) => {
            bridge_core::diagnostics::record(&format!("bridged: phone sign-in failed on this Mac: {error}"));
            return Err(Fault::Mac);
        }
    };
    let sealed = session.seal_text(&reply.to_text()).map_err(|_| Fault::Mac)?;
    socket.send(Message::binary(sealed)).map_err(|_| Fault::Peer)?;
    let device_id = outcome?;
    let (sealer, opener) = session.split();
    Ok((device_id, sealer, opener))
}

/// The socket and the sealer under one lock, so frames go out in counter
/// order whichever thread writes them.
struct Wire {
    socket: WebSocket<DeadlineStream>,
    sealer: Sealer,
}

/// One phone connection shared by the reader and the event forwarder, as
/// `remote::WsLink` is: `control` and `closed` sit outside the mutex so
/// `close()` can interrupt a blocked write.
struct PhoneLink {
    wire: Mutex<Wire>,
    control: TcpStream,
    closed: Arc<AtomicBool>,
}

fn closed_error() -> std::io::Error {
    std::io::Error::new(ErrorKind::BrokenPipe, "connection closed")
}

impl FrameSink for PhoneLink {
    fn send(&self, frame: &[u8]) -> std::io::Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(closed_error());
        }
        let result = {
            let mut wire = self.wire.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.closed.load(Ordering::SeqCst) {
                return Err(closed_error());
            }
            match wire.sealer.seal(PayloadKind::Text, frame) {
                Ok(sealed) => wire.socket.send(Message::binary(sealed)),
                // Out of counters: the session is spent.
                Err(error) => Err(WsError::Io(std::io::Error::other(error))),
            }
        };
        result.map_err(|error| {
            self.close();
            match error {
                WsError::ConnectionClosed | WsError::AlreadyClosed => closed_error(),
                WsError::Io(error) => error,
                other => std::io::Error::other(other),
            }
        })
    }

    fn close(&self) {
        if !self.closed.load(Ordering::SeqCst) {
            if let Ok(mut wire) = self.wire.try_lock() {
                if !self.closed.load(Ordering::SeqCst) {
                    wire.socket.get_mut().write_deadline = Some(Instant::now() + CLOSE_FRAME_TIMEOUT);
                    drop(wire.socket.close(None));
                    drop(wire.socket.flush());
                    wire.socket.get_mut().write_deadline = None;
                }
            }
        }
        self.closed.store(true, Ordering::SeqCst);
        drop(self.control.shutdown(std::net::Shutdown::Both));
    }
}

struct PhoneSource {
    link: Arc<PhoneLink>,
    opener: Opener,
    deadline: Instant,
    core: Arc<BridgeCore>,
    state: Arc<DaemonState>,
    device_id: String,
    /// The phone-link epoch this connection last checked it may stay at.
    seen: u64,
    /// As in `remote::WsSource`.
    drained: bool,
}

impl FrameSource for PhoneSource {
    fn handshake_deadline(&self) -> Option<Instant> {
        Some(self.deadline)
    }

    fn next(&mut self) -> std::io::Result<Frame> {
        if self.link.closed.load(Ordering::SeqCst) {
            return Ok(Frame::Eof);
        }
        if !phone_link::still_allowed(&self.core, &self.device_id, &mut self.seen) {
            self.link.close();
            return Ok(Frame::Eof);
        }
        if self.drained && !wait_for_message(&self.state, &self.link.control)? {
            return Ok(Frame::Idle);
        }
        self.drained = false;
        let message = {
            let mut wire = self.link.wire.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.link.closed.load(Ordering::SeqCst) {
                return Ok(Frame::Eof);
            }
            wire.socket.read()
        };
        match message {
            // A frame that does not open poisons the opener: the connection
            // ends here, it is never resynchronised.
            Ok(Message::Binary(frame)) => match self.opener.open(&frame) {
                Ok((PayloadKind::Text, payload)) => Ok(Frame::Line(payload)),
                Ok((PayloadKind::Binary, _)) => Err(invalid("the phone sent bytes where a request belongs")),
                Err(_) => Err(invalid("the phone sent a frame that did not open")),
            },
            Ok(Message::Text(_)) => Err(invalid("plaintext after the handshake")),
            Ok(Message::Ping(_) | Message::Pong(_) | Message::Frame(_)) => Ok(Frame::Idle),
            Ok(Message::Close(_)) | Err(WsError::ConnectionClosed | WsError::AlreadyClosed) => Ok(Frame::Eof),
            Err(WsError::Capacity(_)) => Ok(Frame::TooLong),
            Err(WsError::Io(error)) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                self.drained = true;
                Ok(Frame::Idle)
            }
            Err(WsError::Io(error)) => Err(error),
            Err(other) => Err(invalid(&other.to_string())),
        }
    }
}

fn invalid(message: &str) -> std::io::Error {
    std::io::Error::new(ErrorKind::InvalidData, message.to_owned())
}

#[cfg(test)]
mod tests;
