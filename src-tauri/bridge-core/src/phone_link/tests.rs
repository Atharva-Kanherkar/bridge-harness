use super::*;
use bridge_phone_link::{AuthRequest, ClientHandshake, DeviceKey, LinkContext, RejectCode, PHONE_API_VERSION};
use bridge_protocol::messages::PhoneLinkSettings;
use rusqlite::params;
use std::os::unix::fs::PermissionsExt;

fn install() -> (tempfile::TempDir, Arc<BridgeCore>) {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(BridgeCore::for_tests(dir.path()));
    (dir, core)
}

/// Turned on, with a listener reported on `port`.
fn listening(core: &BridgeCore) {
    save_settings(core, &PhoneLinkSettings { enabled: true, port: DEFAULT_PORT }).unwrap();
    core.phone_link.report(Some(DEFAULT_PORT), None);
}

/// A real handshake against the core's host key, as the listener runs it.
fn session(core: &BridgeCore) -> Bytes32 {
    let host = host_key(core).unwrap();
    let client = ClientHandshake::new(&mut OsRng, host.public_key(), LinkContext::direct()).unwrap();
    let (ready, session) = bridge_phone_link::respond(&mut OsRng, &host, &client.hello_text()).unwrap();
    let phone = client.finish(&ready).unwrap();
    assert_eq!(phone.transcript_hash(), session.transcript_hash());
    *phone.transcript_hash()
}

fn redeem(core: &BridgeCore, offer: &PairingOffer, key: &DeviceKey) -> Result<String, SignInError> {
    let th = session(core);
    let request = AuthRequest::ticket(key, &th, &offer.device_id, &offer.ticket, "Ada's iPhone", PHONE_API_VERSION);
    sign_in(core, &request, &th)
}

fn again(core: &BridgeCore, device_id: &str, key: &DeviceKey) -> Result<String, SignInError> {
    let th = session(core);
    sign_in(core, &AuthRequest::device_key(key, &th, device_id, PHONE_API_VERSION), &th)
}

fn rejected(result: Result<String, SignInError>) -> RejectCode {
    match result {
        Err(SignInError::Rejected(code)) => code,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn off_by_default_and_settings_round_trip_without_syncing() {
    let (_dir, core) = install();
    let status = status(&core).unwrap();
    assert_eq!(status.settings, PhoneLinkSettings { enabled: false, port: DEFAULT_PORT });
    assert!(!status.listening);
    assert!(status.devices.is_empty());
    assert!(!host_key::path(&crate::acp_agents::data_dir(&core)).exists(), "no key until the link is turned on");

    let saved = save_settings(&core, &PhoneLinkSettings { enabled: true, port: 0 }).unwrap();
    assert_eq!(saved.settings, PhoneLinkSettings { enabled: true, port: 0 });
    assert!(host_key::path(&crate::acp_agents::data_dir(&core)).exists());
    assert!(save_settings(&core, &PhoneLinkSettings { enabled: true, port: 80 }).is_err());

    // Stored beside the companion settings, outside every synced table.
    let db = core.db.lock().unwrap();
    let kind: String = db.query_row("SELECT kind FROM configuration_entries WHERE kind='phone_link'", [], |row| row.get(0)).unwrap();
    assert_eq!(kind, "phone_link");
}

#[test]
fn the_host_key_survives_a_restart_and_a_bad_file_is_refused_not_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let first = host_key::load_or_create(dir.path()).unwrap().public_key();
    let path = host_key::path(dir.path());
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(host_key::load_or_create(dir.path()).unwrap().public_key(), first);

    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    let error = host_key::load_or_create(dir.path()).err().unwrap().to_string();
    assert!(error.contains("other accounts"), "{error}");

    std::fs::write(&path, [1u8; 31]).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(host_key::load_or_create(dir.path()).is_err());
    assert_eq!(std::fs::metadata(&path).unwrap().len(), 31, "the file is left for the person to look at");

    std::fs::remove_file(&path).unwrap();
    std::os::unix::fs::symlink(dir.path().join("elsewhere"), &path).unwrap();
    assert!(host_key::read(dir.path()).is_err(), "a symlink is not followed");

    let replaced = host_key::replace(dir.path()).unwrap().public_key();
    assert_ne!(replaced, first);
    assert!(!std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
}

#[test]
fn a_host_with_no_listener_says_so_rather_than_not_yet() {
    let (_dir, core) = install();
    save_settings(&core, &PhoneLinkSettings { enabled: true, port: DEFAULT_PORT }).unwrap();
    let embedded = status(&core).unwrap();
    assert!(!embedded.listening);
    assert_eq!(embedded.last_error.as_deref(), Some(NO_LISTENER_HERE));
    core.phone_link.mark_supervised();
    assert_eq!(status(&core).unwrap().last_error, None, "bridged has not bound yet: that is \"not yet\"");
    save_settings(&core, &PhoneLinkSettings { enabled: false, port: DEFAULT_PORT }).unwrap();
    assert_eq!(status(&core).unwrap().last_error, None);
}

#[test]
fn an_offer_needs_the_link_on_and_listening() {
    let (_dir, core) = install();
    assert!(create_offer(&core).err().unwrap().to_string().contains("Turn on"));
    save_settings(&core, &PhoneLinkSettings { enabled: true, port: DEFAULT_PORT }).unwrap();
    core.phone_link.report(None, Some("port in use".into()));
    let error = create_offer(&core).err().unwrap().to_string();
    assert!(error.contains("port in use"), "{error}");
}

#[test]
fn an_offer_carries_the_host_key_and_stores_only_the_tickets_hash() {
    let (_dir, core) = install();
    listening(&core);
    if status(&core).unwrap().endpoints.is_empty() {
        // A machine with no private address (some CI runners) cannot make
        // an offer; the refusal is the behaviour under test there.
        assert!(create_offer(&core).err().unwrap().to_string().contains("no address"));
        return;
    }
    let made = create_offer(&core).unwrap();
    assert!(!made.qr.is_empty());
    let offer = PairingOffer::decode(&made.link, now_ms() as u64).unwrap();
    assert_eq!(offer.host_key, host_key(&core).unwrap().public_key_text());
    assert_eq!(offer.device_id, made.device_id);
    assert!(offer.relay.is_none());

    let db = core.db.lock().unwrap();
    let (hash, expires): (Vec<u8>, i64) = db
        .query_row("SELECT ticket_hash,ticket_expires_at FROM phone_devices WHERE device_id=?1", params![offer.device_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(hash, bridge_phone_link::hash_ticket(&offer.ticket).unwrap().to_vec());
    assert_eq!(expires as u64, offer.expires_at);
    let dump: String = db
        .query_row("SELECT group_concat(quote(device_id)||quote(ticket_hash)||coalesce(name,'')) FROM phone_devices", [], |row| row.get(0))
        .unwrap();
    assert!(!dump.contains(&offer.ticket));
}

/// Registry behaviour, without needing a network address for the offer.
fn offer_row(core: &BridgeCore, device_id: &str, expires_in: i64) -> String {
    let (ticket, hash) = new_ticket(&mut OsRng);
    let now = now_ms();
    registry::insert_offer(&core.db.lock().unwrap(), device_id, &hash, now + expires_in, now).unwrap();
    ticket
}

fn manual_offer(core: &BridgeCore, device_id: &str, expires_in: i64) -> PairingOffer {
    let ticket = offer_row(core, device_id, expires_in);
    PairingOffer {
        v: LINK_VERSION,
        mac_name: "Mac".into(),
        endpoints: vec!["ws://192.168.1.2:4319".into()],
        host_key: host_key(core).unwrap().public_key_text(),
        device_id: device_id.into(),
        ticket,
        expires_at: 0,
        relay: None,
    }
}

#[test]
fn a_ticket_pairs_once_then_the_device_key_signs_in() {
    let (_dir, core) = install();
    listening(&core);
    let offer = manual_offer(&core, "dev-a", 60_000);
    let key = DeviceKey::generate(&mut OsRng);
    assert_eq!(redeem(&core, &offer, &key).unwrap(), "dev-a");
    assert_eq!(rejected(redeem(&core, &offer, &key)), RejectCode::TicketUsed);
    assert_eq!(again(&core, "dev-a", &key).unwrap(), "dev-a");

    let devices = status(&core).unwrap().devices;
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].name, "Ada's iPhone");
    assert!(devices[0].last_seen_at.is_some());
    assert!(!devices[0].connected);
    let guard = core.phone_link.connect("dev-a");
    assert!(status(&core).unwrap().devices[0].connected);
    drop(guard);
    assert!(!status(&core).unwrap().devices[0].connected);
}

#[test]
fn refusals_say_only_what_the_presenter_may_know() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);

    // Unknown device.
    let mut stranger = manual_offer(&core, "dev-x", 60_000);
    stranger.device_id = "nobody".into();
    assert_eq!(rejected(redeem(&core, &stranger, &key)), RejectCode::UnknownDevice);

    // Wrong ticket on an expired offer: the expiry is not revealed.
    let mut expired = manual_offer(&core, "dev-old", -1);
    let real_ticket = expired.ticket.clone();
    expired.ticket = new_ticket(&mut OsRng).0;
    assert_eq!(rejected(redeem(&core, &expired, &key)), RejectCode::BadProof);
    expired.ticket = real_ticket;
    assert_eq!(rejected(redeem(&core, &expired, &key)), RejectCode::TicketExpired);

    // A proof over another session.
    let offer = manual_offer(&core, "dev-b", 60_000);
    let th = session(&core);
    let other = session(&core);
    let request = AuthRequest::ticket(&key, &other, &offer.device_id, &offer.ticket, "Phone", PHONE_API_VERSION);
    assert_eq!(rejected(sign_in(&core, &request, &th)), RejectCode::BadProof);

    // A device key that is not the paired one.
    assert_eq!(redeem(&core, &offer, &key).unwrap(), "dev-b");
    let impostor = DeviceKey::generate(&mut OsRng);
    assert_eq!(rejected(again(&core, "dev-b", &impostor)), RejectCode::BadProof);

    // An offer nobody redeemed has no key to prove.
    let _ = manual_offer(&core, "dev-c", 60_000);
    assert_eq!(rejected(again(&core, "dev-c", &key)), RejectCode::UnknownDevice);
}

#[test]
fn a_new_offer_cancels_the_unredeemed_one() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    let first = manual_offer(&core, "dev-1", 60_000);
    let second = manual_offer(&core, "dev-2", 60_000);
    assert_eq!(rejected(redeem(&core, &first, &key)), RejectCode::UnknownDevice);
    assert_eq!(redeem(&core, &second, &key).unwrap(), "dev-2");
    // Pairing survives the next offer.
    let _ = manual_offer(&core, "dev-3", 60_000);
    assert_eq!(again(&core, "dev-2", &key).unwrap(), "dev-2");
}

#[test]
fn a_cancelled_offer_and_one_left_when_the_link_turns_off_stop_working() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    let cancelled = manual_offer(&core, "dev-c", 60_000);
    cancel_offer(&core, "dev-c").unwrap();
    assert_eq!(rejected(redeem(&core, &cancelled, &key)), RejectCode::UnknownDevice);

    // A cancel aimed at a paired phone leaves it paired; a second cancel is fine.
    let paired = manual_offer(&core, "dev-p", 60_000);
    redeem(&core, &paired, &key).unwrap();
    cancel_offer(&core, "dev-p").unwrap();
    cancel_offer(&core, "dev-c").unwrap();
    assert_eq!(again(&core, "dev-p", &key).unwrap(), "dev-p");

    // Off and on again inside the ten minutes: the code left on screen is dead.
    let left = manual_offer(&core, "dev-l", 60_000);
    save_settings(&core, &PhoneLinkSettings { enabled: false, port: DEFAULT_PORT }).unwrap();
    listening(&core);
    assert_eq!(rejected(redeem(&core, &left, &DeviceKey::generate(&mut OsRng))), RejectCode::UnknownDevice);
    assert_eq!(again(&core, "dev-p", &key).unwrap(), "dev-p");
}

#[test]
fn revoking_refuses_the_key_and_moves_the_epoch() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    redeem(&core, &manual_offer(&core, "dev-r", 60_000), &key).unwrap();
    let mut seen = core.phone_link.epoch();
    assert!(still_allowed(&core, "dev-r", &mut seen));

    revoke_device(&core, "dev-r").unwrap();
    assert!(!still_allowed(&core, "dev-r", &mut seen));
    assert_eq!(rejected(again(&core, "dev-r", &key)), RejectCode::Revoked);
    assert!(status(&core).unwrap().devices.is_empty());
    assert!(revoke_device(&core, "dev-r").is_err());
    assert!(rename_device(&core, "dev-r", "x").is_err());
}

#[test]
fn turning_the_link_off_closes_phones_and_turning_it_on_lets_them_back() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    redeem(&core, &manual_offer(&core, "dev-o", 60_000), &key).unwrap();
    let mut seen = core.phone_link.epoch();
    save_settings(&core, &PhoneLinkSettings { enabled: false, port: DEFAULT_PORT }).unwrap();
    assert!(!still_allowed(&core, "dev-o", &mut seen));
    assert!(!status(&core).unwrap().listening, "an off link is never reported listening");
    listening(&core);
    assert!(still_allowed(&core, "dev-o", &mut seen));
}

#[test]
fn reset_makes_a_new_key_and_forgets_every_phone() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    redeem(&core, &manual_offer(&core, "dev-z", 60_000), &key).unwrap();
    let before = host_key(&core).unwrap().public_key();
    let mut seen = core.phone_link.epoch();
    let status = reset(&core).unwrap();
    assert!(status.devices.is_empty());
    assert_ne!(host_key(&core).unwrap().public_key(), before);
    assert_eq!(host_key::read(&crate::acp_agents::data_dir(&core)).unwrap().unwrap().public_key(), host_key(&core).unwrap().public_key());
    assert!(!still_allowed(&core, "dev-z", &mut seen));
    assert_eq!(rejected(again(&core, "dev-z", &key)), RejectCode::UnknownDevice);
}

#[test]
fn rename_trims_caps_and_refuses_empty() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    redeem(&core, &manual_offer(&core, "dev-n", 60_000), &key).unwrap();
    let renamed = rename_device(&core, "dev-n", &format!("  Work\u{7}phone {}  ", "x".repeat(100))).unwrap();
    let name = &renamed.devices[0].name;
    assert!(name.starts_with("Workphone x"));
    assert_eq!(name.chars().count(), registry::MAX_NAME_CHARS);
    assert!(rename_device(&core, "dev-n", " \t ").is_err());
}

#[test]
fn purge_drops_old_revocations_and_dead_offers() {
    let (_dir, core) = install();
    listening(&core);
    let key = DeviceKey::generate(&mut OsRng);
    redeem(&core, &manual_offer(&core, "dev-p", 60_000), &key).unwrap();
    revoke_device(&core, "dev-p").unwrap();
    let _ = manual_offer(&core, "dev-q", -1);
    let db = core.db.lock().unwrap();
    let count = |db: &rusqlite::Connection| db.query_row("SELECT count(*) FROM phone_devices", [], |row| row.get::<_, i64>(0)).unwrap();
    registry::purge(&db, now_ms()).unwrap();
    assert_eq!(count(&db), 1, "the dead offer goes, the fresh revocation stays");
    registry::purge(&db, now_ms() + registry::KEEP_REVOKED_MS + 1).unwrap();
    assert_eq!(count(&db), 0);
}

#[test]
fn a_phone_too_old_is_refused_before_the_registry_is_read() {
    let (_dir, core) = install();
    let th = session(&core);
    let key = DeviceKey::generate(&mut OsRng);
    let mut request = AuthRequest::device_key(&key, &th, "anyone", PHONE_API_VERSION);
    if let AuthRequest::DeviceKey { protocol_version, .. } = &mut request {
        *protocol_version = MIN_PHONE_API_VERSION - 1;
    }
    assert_eq!(rejected(sign_in(&core, &request, &th)), RejectCode::Incompatible);
}

#[test]
fn the_registry_table_holds_no_secret_columns() {
    let (_dir, core) = install();
    let db = core.db.lock().unwrap();
    let columns: Vec<String> = db
        .prepare("SELECT name FROM pragma_table_info('phone_devices')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for column in &columns {
        assert!(!column.contains("secret") && column != "ticket" && column != "token", "{column}");
    }
    assert!(columns.contains(&"ticket_hash".to_owned()));
}
