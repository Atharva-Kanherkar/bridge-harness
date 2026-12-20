use super::client::{CallError, Client, Me, Owner, PushResult, WireChange, PUSH_BATCH};
use super::collection::{valid_record_id, valid_scope_key, Applied, Collection, LocalChange, PulledRecord};
use super::config::Config;
use super::policy::{EffectiveTelemetry, OrgPolicy};
use super::store::{self, Device, OutboxRow};
use crate::runtime::BridgeCore;
use crate::BridgeError;
use bridge_protocol::messages::AccountUser;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, Transaction};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;
use zeroize::Zeroizing;

const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
const MAX_PAGES_PER_PASS: usize = 50;
const MAX_PUSH_BATCHES: usize = 20;
const ROW_BACKOFF_BASE: Duration = Duration::from_secs(30);
const ROW_BACKOFF_CAP: Duration = Duration::from_secs(30 * 60);

pub(crate) use crate::bridge_account::{CloudToken, OrgSession};

pub(crate) trait Auth: Send + Sync {
    fn token(&self, person_id: &str) -> Option<Zeroizing<String>>;
    fn refresh(&self, person_id: &str, rejected: Option<&str>) -> CloudToken;
    fn select_org(&self, person_id: &str, organization_id: &str) -> OrgSession;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Idle {
    NoAddress,
    SignedOut,
    NothingOn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Idle(Idle),
    Synced { changed: bool },
    Held { changed: bool },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PassError {
    SignInAgain,
    DeviceRevoked,
    Unreachable,
    TimedOut,
    Server(u16),
    Rejected(u16),
    Malformed,
    PersonChanged,
    Local(String),
}

impl PassError {
    pub fn message(&self) -> String {
        match self {
            Self::SignInAgain => "Bridge Cloud did not accept your sign-in. Sign in to Bridge again to sync.".into(),
            Self::DeviceRevoked => "Bridge Cloud removed this Mac from your devices, so it stopped syncing. Sign in to Bridge again to sync.".into(),
            Self::Unreachable => "Bridge could not reach Bridge Cloud. It will try again.".into(),
            Self::TimedOut => "Bridge Cloud is busy and did not answer in time. Bridge will try again.".into(),
            Self::Server(status) => format!("Bridge Cloud had a problem (error {status}). Bridge will try again."),
            Self::Rejected(status) => format!("Bridge Cloud refused a request from this version of Bridge (error {status})."),
            Self::Malformed => "Bridge Cloud sent an answer this version of Bridge cannot read.".into(),
            Self::PersonChanged => String::new(),
            Self::Local(message) => message.clone(),
        }
    }

    pub fn transient(&self) -> bool {
        matches!(self, Self::Unreachable | Self::TimedOut | Self::Server(_) | Self::Malformed | Self::Local(_))
    }
}

impl From<CallError> for PassError {
    fn from(error: CallError) -> Self {
        match error {
            CallError::Unauthorized => Self::SignInAgain,
            CallError::DeviceRevoked => Self::DeviceRevoked,
            CallError::NotFound | CallError::Malformed => Self::Malformed,
            CallError::Unreachable => Self::Unreachable,
            CallError::TimedOut => Self::TimedOut,
            CallError::Server(status) => Self::Server(status),
            CallError::Rejected(status) => Self::Rejected(status),
            CallError::PersonChanged => Self::PersonChanged,
        }
    }
}

impl From<BridgeError> for PassError {
    fn from(error: BridgeError) -> Self {
        Self::Local(format!("Bridge could not update its sync records: {error}"))
    }
}

impl From<rusqlite::Error> for PassError {
    fn from(error: rusqlite::Error) -> Self {
        BridgeError::from(error).into()
    }
}

pub(crate) fn backoff(attempt: u32, base: Duration, cap: Duration, unit: f64) -> Duration {
    let full = base.saturating_mul(2u32.saturating_pow(attempt.min(16))).min(cap);
    full.mul_f64(0.5 + 0.5 * unit.clamp(0.0, 1.0))
}

pub(crate) fn jitter() -> f64 {
    let bits = uuid::Uuid::new_v4().as_u128() as u64;
    bits as f64 / u64::MAX as f64
}

fn signed_in(core: &BridgeCore) -> Result<Option<AccountUser>, PassError> {
    let db = core.try_db()?;
    Ok(crate::bridge_account::stored_user(&db)?)
}

fn asks_with_nothing_on(core: &BridgeCore, person_id: &str) -> Result<bool, PassError> {
    let db = core.try_db()?;
    Ok(store::has_team_data(&db, person_id)? || store::may_be_managed(&db, person_id)?)
}

pub(crate) fn in_pass(core: &BridgeCore, person_id: &str, collections: &[Arc<dyn Collection>]) -> Result<Vec<Arc<dyn Collection>>, PassError> {
    let db = core.try_db()?;
    let switches = store::switches(&db, person_id)?;
    let (held, _) = store::held_collections(&db, person_id, collections.iter().map(|collection| collection.name()))?;
    Ok(collections
        .iter()
        .filter(|collection| {
            held.contains(collection.name()) || switches.iter().any(|switch| switch.enabled && switch.collection == collection.name())
        })
        .cloned()
        .collect())
}

pub(crate) fn run(
    core: &BridgeCore,
    config: Option<&Config>,
    auth: &dyn Auth,
    collections: &[Arc<dyn Collection>],
    now: DateTime<Utc>,
) -> Result<Outcome, PassError> {
    let requested = core.sync.take_management_check_request();
    let Some(config) = config else { return Ok(Outcome::Idle(Idle::NoAddress)) };
    let Some(person) = signed_in(core)? else { return Ok(Outcome::Idle(Idle::SignedOut)) };
    let on = in_pass(core, &person.id, collections)?;
    if on.is_empty() {
        let checking = !asks_with_nothing_on(core, &person.id)?;
        if checking && !requested && !store::management_check_due(&*core.try_db()?, &person.id, now)? {
            return Ok(Outcome::Idle(Idle::NothingOn));
        }
        let mut pass = Pass::open(core, config, auth, person, Vec::new(), Vec::new(), now)?;
        let me = pass.who_am_i()?;
        pass.management_checked()?;
        pass.drop_departed(&me)?;
        let holds = me.person.managed_org_id.as_deref().is_some_and(|org_id| {
            me.owners
                .iter()
                .find(|owner| owner.kind == "org" && owner.org_id.as_deref() == Some(org_id))
                .and_then(|owner| owner.policy.as_ref())
                .is_some_and(|policy| collections.iter().any(|collection| policy.blocks_personal(collection.name())))
        });
        if holds {
            if !pass.managed_gate(&me)? {
                return Ok(Outcome::Held { changed: pass.changed });
            }
            if !in_pass(core, &pass.person.id, collections)?.is_empty() {
                return run(core, Some(config), auth, collections, now);
            }
        }
        if checking && !pass.changed {
            return Ok(Outcome::Idle(Idle::NothingOn));
        }
        return Ok(Outcome::Synced { changed: pass.changed });
    }
    let mut pass = Pass::open(core, config, auth, person, on, collections.iter().map(|collection| collection.name()).collect(), now)?;
    let me = pass.who_am_i()?;
    pass.management_checked()?;
    pass.register(&me)?;
    pass.drop_departed(&me)?;
    if !pass.managed_gate(&me)? {
        return Ok(Outcome::Held { changed: pass.changed });
    }
    pass.hold(collections)?;
    pass.on = in_pass(core, &pass.person.id, collections)?;
    for owner in &me.owners {
        pass.sync_owner(owner)?;
    }
    pass.sync_notes(&me)?;
    pass.finish()?;
    Ok(Outcome::Synced { changed: pass.changed })
}

struct Pass<'a> {
    core: &'a BridgeCore,
    client: Client,
    auth: &'a dyn Auth,
    token: Zeroizing<String>,
    refreshed: bool,
    device: Device,
    person: AccountUser,
    on: Vec<Arc<dyn Collection>>,
    all_collections: Vec<&'static str>,
    now: DateTime<Utc>,
    changed: bool,
    errored: BTreeSet<&'static str>,
    personal: bool,
    shared: Option<String>,
    held: BTreeSet<&'static str>,
    policies: BTreeMap<String, OrgPolicy>,
}

pub(crate) struct Session<'a> {
    pass: Pass<'a>,
}

impl<'a> Session<'a> {
    pub fn open(core: &'a BridgeCore, config: &Config, auth: &'a dyn Auth) -> Result<Self, PassError> {
        let Some(person) = signed_in(core)? else { return Err(PassError::PersonChanged) };
        Ok(Self { pass: Pass::open(core, config, auth, person, Vec::new(), Vec::new(), Utc::now())? })
    }

    pub fn person_id(&self) -> &str {
        &self.pass.person.id
    }

    pub fn bearer(&self) -> (&str, &str) {
        (self.pass.token.as_str(), &self.pass.device.id)
    }

    pub fn device_id(&self) -> &str {
        &self.pass.device.id
    }

    pub fn me(&mut self) -> Result<Me, PassError> {
        let me = self.pass.who_am_i()?;
        self.pass.register(&me)?;
        Ok(me)
    }

    pub fn with_timeouts(mut self, config: &Config, connect: Duration, total: Duration) -> Result<Self, PassError> {
        self.pass.client = Client::with_timeouts(config, connect, total)?;
        Ok(self)
    }

    pub fn who_am_i(&mut self) -> Result<Me, PassError> {
        self.pass.who_am_i()
    }

    pub fn call<T>(&mut self, request: impl Fn(&Client, &str, &str) -> Result<T, CallError>) -> Result<T, CallError> {
        self.pass.call(request)
    }

    pub fn same_person(&self) -> Result<(), PassError> {
        self.pass.same_person()
    }

    pub fn sync_owners(&mut self, me: &Me) -> Result<(), PassError> {
        self.pass.drop_departed(me)
    }
}

impl super::notes::PageCloud for Session<'_> {
    fn push(&mut self, page_id: &str, owner_id: &str, updates: &[super::client::WireUpdate]) -> Result<super::client::PagePushAnswer, CallError> {
        self.pass.push_page(page_id, owner_id, updates)
    }
    fn pull(&mut self, page_id: &str, after: u64) -> Result<super::client::PagePullAnswer, CallError> {
        super::notes::PageCloud::pull(&mut self.pass, page_id, after)
    }
    fn state(&mut self, page_id: &str, sha256: &str) -> Result<Vec<u8>, CallError> {
        super::notes::PageCloud::state(&mut self.pass, page_id, sha256)
    }
    fn changes(&mut self, owner_id: &str, after: u64) -> Result<super::client::ChangesAnswer, CallError> {
        super::notes::PageCloud::changes(&mut self.pass, owner_id, after)
    }
    fn presign(&mut self, page_id: &str, sha256: &str, mime: &str, size: u64) -> Result<Result<super::client::PresignAnswer, super::client::Refusal>, CallError> {
        super::notes::PageCloud::presign(&mut self.pass, page_id, sha256, mime, size)
    }
    fn upload(&mut self, url: &str, headers: &BTreeMap<String, String>, bytes: Vec<u8>) -> Result<(), CallError> {
        super::notes::PageCloud::upload(&mut self.pass, url, headers, bytes)
    }
    fn commit(&mut self, page_id: &str, sha256: &str) -> Result<Result<(), super::client::Refusal>, CallError> {
        super::notes::PageCloud::commit(&mut self.pass, page_id, sha256)
    }
    fn asset(&mut self, page_id: &str, hash: &str) -> Result<super::client::AssetDownload, CallError> {
        super::notes::PageCloud::asset(&mut self.pass, page_id, hash)
    }
}

impl super::notes::PageCloud for Pass<'_> {
    fn push(&mut self, page_id: &str, owner_id: &str, updates: &[super::client::WireUpdate]) -> Result<super::client::PagePushAnswer, CallError> {
        self.push_page(page_id, owner_id, updates)
    }
    fn pull(&mut self, page_id: &str, after: u64) -> Result<super::client::PagePullAnswer, CallError> {
        self.call(|client, token, device| client.page_pull(token, device, page_id, after))
    }
    fn state(&mut self, page_id: &str, sha256: &str) -> Result<Vec<u8>, CallError> {
        self.call(|client, token, device| client.page_state(token, device, page_id, sha256))
    }
    fn changes(&mut self, owner_id: &str, after: u64) -> Result<super::client::ChangesAnswer, CallError> {
        self.call(|client, token, device| client.page_changes(token, device, owner_id, after))
    }
    fn presign(&mut self, page_id: &str, sha256: &str, mime: &str, size: u64) -> Result<Result<super::client::PresignAnswer, super::client::Refusal>, CallError> {
        self.call(|client, token, device| client.asset_presign(token, device, page_id, sha256, mime, size))
    }
    fn upload(&mut self, url: &str, headers: &BTreeMap<String, String>, bytes: Vec<u8>) -> Result<(), CallError> {
        self.client.upload_presigned(url, headers, bytes)
    }
    fn commit(&mut self, page_id: &str, sha256: &str) -> Result<Result<(), super::client::Refusal>, CallError> {
        self.call(|client, token, device| client.asset_commit(token, device, page_id, sha256))
    }
    fn asset(&mut self, page_id: &str, hash: &str) -> Result<super::client::AssetDownload, CallError> {
        self.call(|client, token, device| client.asset_get(token, device, page_id, hash))
    }
}

impl Pass<'_> {
    fn push_page(&mut self, page_id: &str, owner_id: &str, updates: &[super::client::WireUpdate]) -> Result<super::client::PagePushAnswer, CallError> {
        self.call(|client, token, device| client.page_push(token, device, page_id, owner_id, updates))
    }

    fn sync_notes(&mut self, me: &Me) -> Result<(), PassError> {
        let name = super::notes::NAME;
        if !self.on.iter().any(|collection| collection.name() == name) {
            return Ok(());
        }
        self.same_person()?;
        let notes = self.core.notes.clone();
        let owners: Vec<Owner> = me
            .owners
            .iter()
            .filter(|owner| match owner.kind.as_str() {
                "person" => !self.held.contains(name),
                _ => owner.org_id.as_ref().and_then(|org_id| self.policies.get(org_id)).is_none_or(|policy| policy.allows(name)),
            })
            .cloned()
            .collect();
        let targets = super::notes::notes_targets(&notes, &owners, &me.owners)?;
        let mut errors = Vec::new();
        for target in targets {
            self.same_person()?;
            match super::notes::sync_space(&notes, self, &target) {
                Ok(report) => {
                    self.changed |= report.moved();
                    errors.extend(report.page_errors);
                    if report.assets_unavailable {
                        errors.push((String::new(), "This Bridge Cloud does not store images yet, so images stay on this Mac.".into()));
                    }
                }
                Err(CallError::NotFound) => {}
                Err(CallError::Rejected(403)) => errors.push((String::new(), "Your organization keeps notes out of Bridge Cloud.".into())),
                Err(error) => return Err(error.into()),
            }
        }
        self.same_person()?;
        let core = self.core;
        match super::mirror::sync_due(core, self, Utc::now()) {
            Ok(moved) => self.changed |= moved,
            Err(CallError::NotFound | CallError::Rejected(_)) => {}
            Err(error) => return Err(error.into()),
        }
        if let Some(line) = super::notes::error_line(&errors) {
            let db = self.core.try_db()?;
            store::mark_error(&db, &self.person.id, name, &line)?;
            self.errored.insert(name);
        }
        Ok(())
    }
}

pub(crate) fn notes_pass(core: &BridgeCore, config: Option<&Config>, auth: &dyn Auth, collections: &[Arc<dyn Collection>]) -> Result<bool, PassError> {
    let Some(config) = config else { return Ok(false) };
    let Some(person) = signed_in(core)? else { return Ok(false) };
    let on = in_pass(core, &person.id, collections)?;
    let notes_on = on.iter().any(|collection| collection.name() == super::notes::NAME);
    let held = store::held_collections(&*core.try_db()?, &person.id, [super::notes::NAME])?.0;
    if !notes_on || !held.is_empty() {
        return Ok(false);
    }
    let notes = core.notes.clone();
    let targets = super::notes::bound_targets(&notes)?;
    if targets.is_empty() && !super::mirror::has_work(&notes, Utc::now())? {
        return Ok(false);
    }
    let mut pass = Pass::open(core, config, auth, person, on, Vec::new(), Utc::now())?;
    let mut moved = false;
    for target in targets {
        pass.same_person()?;
        match super::notes::sync_space(&notes, &mut pass, &target) {
            Ok(report) => {
                moved |= report.moved();
                core.comment_runs.note_pending(report.pending_dispatches);
            }
            Err(CallError::NotFound | CallError::Rejected(_)) => {}
            Err(error) => return Err(error.into()),
        }
    }
    pass.same_person()?;
    match super::mirror::sync_due(core, &mut pass, Utc::now()) {
        Ok(changed) => moved |= changed,
        Err(CallError::NotFound | CallError::Rejected(_)) => {}
        Err(error) => return Err(error.into()),
    }
    Ok(moved)
}

impl<'a> Pass<'a> {
    fn open(
        core: &'a BridgeCore,
        config: &Config,
        auth: &'a dyn Auth,
        person: AccountUser,
        on: Vec<Arc<dyn Collection>>,
        all_collections: Vec<&'static str>,
        now: DateTime<Utc>,
    ) -> Result<Self, PassError> {
        let device = {
            let db = core.try_db()?;
            store::device(&db, &person.id)?
        };
        let token = match auth.token(&person.id) {
            Some(token) => token,
            None => match auth.refresh(&person.id, None) {
                CloudToken::Token(token) => token,
                CloudToken::Unreachable => return Err(PassError::Unreachable),
                CloudToken::SignedOut => return Err(PassError::SignInAgain),
            },
        };
        let pass = Pass {
            core,
            client: Client::new(config)?,
            auth,
            token,
            refreshed: false,
            device,
            person,
            on,
            all_collections,
            now,
            changed: false,
            errored: BTreeSet::new(),
            personal: false,
            shared: None,
            held: BTreeSet::new(),
            policies: BTreeMap::new(),
        };
        pass.same_person()?;
        Ok(pass)
    }
}

impl Pass<'_> {
    fn call<T>(&mut self, request: impl Fn(&Client, &str, &str) -> Result<T, CallError>) -> Result<T, CallError> {
        match request(&self.client, &self.token, &self.device.id) {
            Err(CallError::Unauthorized) if !self.refreshed => {
                self.refreshed = true;
                self.still_them()?;
                self.token = match self.auth.refresh(&self.person.id, Some(&self.token)) {
                    CloudToken::Token(token) => token,
                    CloudToken::Unreachable => return Err(CallError::Unreachable),
                    CloudToken::SignedOut => return Err(CallError::Unauthorized),
                };
                self.still_them()?;
                request(&self.client, &self.token, &self.device.id)
            }
            other => other,
        }
    }

    fn still_them(&self) -> Result<(), CallError> {
        self.same_person().map_err(|_| CallError::PersonChanged)
    }

    fn same_person(&self) -> Result<(), PassError> {
        match signed_in(self.core)? {
            Some(person) if person.id == self.person.id => Ok(()),
            _ => Err(PassError::PersonChanged),
        }
    }

    fn who_am_i(&mut self) -> Result<Me, PassError> {
        let person = self.person.clone();
        match self.call(|client, token, device| client.me(token, device, &person)) {
            Ok(me) => self.check(me),
            Err(CallError::Unauthorized | CallError::DeviceRevoked) => self.as_a_new_device(),
            Err(error) => Err(error.into()),
        }
    }

    fn management_checked(&self) -> Result<(), PassError> {
        self.same_person()?;
        store::management_checked(&*self.core.try_db()?, &self.person.id, self.now)?;
        Ok(())
    }

    fn check(&self, me: Me) -> Result<Me, PassError> {
        if me.person.id == self.person.id {
            Ok(me)
        } else {
            Err(PassError::SignInAgain)
        }
    }

    fn as_a_new_device(&mut self) -> Result<Me, PassError> {
        self.same_person()?;
        let candidate = Device { id: store::new_device_id(), name: self.device.name.clone() };
        let me = match self.client.me(&self.token, &candidate.id, &self.person) {
            Ok(me) => me,
            Err(CallError::DeviceRevoked) => {
                self.drop_all_shared()?;
                return Err(PassError::DeviceRevoked);
            }
            Err(error) => return Err(error.into()),
        };
        let me = self.check(me)?;
        self.same_person()?;
        let settled = {
            let db = self.core.try_db()?;
            store::replace_device(&db, &self.person.id, &self.device.id, &candidate.id)?
        };
        self.device = settled;
        Ok(me)
    }

    fn register(&mut self, me: &Me) -> Result<(), PassError> {
        if me.devices.iter().any(|device| device.id == self.device.id && device.revoked_at.is_none()) {
            return Ok(());
        }
        self.same_person()?;
        let device = self.device.clone();
        self.call(|client, token, _| client.register_device(token, &device)).map_err(PassError::from)
    }

    fn drop_departed(&mut self, me: &Me) -> Result<(), PassError> {
        self.same_person()?;
        let listed: BTreeSet<&str> = me.owners.iter().map(|owner| owner.id.as_str()).collect();
        let owner_rows: Vec<store::CloudOwnerRow> = me
            .owners
            .iter()
            .map(|owner| store::CloudOwnerRow {
                owner_id: owner.id.clone(),
                kind: owner.kind.clone(),
                name: if owner.name.is_empty() { owner.id.clone() } else { owner.name.clone() },
                org_id: owner.org_id.clone(),
                parent_owner_id: owner.parent_owner_id.clone(),
                role: if owner.role.is_empty() { "member".to_string() } else { owner.role.clone() },
                workos_organization_id: owner.workos_organization_id.clone(),
            })
            .collect();
        let policies: Vec<store::OrgPolicyRow> = me
            .owners
            .iter()
            .filter(|owner| owner.kind == "org")
            .filter_map(|owner| {
                Some(store::OrgPolicyRow {
                    org_id: owner.org_id.clone()?,
                    org_name: org_name(owner),
                    policy: owner.policy.clone().unwrap_or_default(),
                })
            })
            .collect();
        self.policies = policies.iter().map(|row| (row.org_id.clone(), row.policy.clone())).collect();
        let telemetry = me.person.managed_org_id.as_deref().and_then(|org_id| {
            let row = policies.iter().find(|row| row.org_id == org_id)?;
            let owner = me.owners.iter().find(|owner| owner.kind == "org" && owner.org_id.as_deref() == Some(org_id));
            Some(EffectiveTelemetry::from_cloud(org_id, &row.org_name, &row.policy, owner.and_then(|owner| owner.telemetry.as_ref())))
        });
        let mut dropped_any = false;
        let telemetry_changed: bool;
        let workflows = {
            let mut db = self.core.try_db()?;
            let tx = db.transaction()?;
            for owner_id in store::shared_owners(&tx, &self.person.id)? {
                if !listed.contains(owner_id.as_str()) {
                    store::forget_owner(&tx, &owner_id)?;
                    self.changed = true;
                    dropped_any = true;
                }
            }
            store::replace_owners(&tx, &self.person.id, &owner_rows, self.now)?;
            self.changed |= store::replace_org_policies(&tx, &self.person.id, &policies, self.now)?;
            telemetry_changed = match &telemetry {
                Some(telemetry) => store::record_telemetry(&tx, &self.person.id, telemetry, self.now)?,
                None => store::clear_telemetry(&tx, &self.person.id)?,
            };
            self.changed |= telemetry_changed;
            let workflows = if dropped_any { super::workflows::reconcile_shared(&tx)? } else { Default::default() };
            tx.commit()?;
            workflows
        };
        workflows.finish(self.core);
        if telemetry_changed {
            crate::team_telemetry::wake(self.core);
        }
        if dropped_any {
            self.core.events.publish(crate::events::CoreEvent::MemoryChanged {
                scope_key: bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE.to_string(),
            });
        }
        Ok(())
    }

    fn drop_all_shared(&mut self) -> Result<(), PassError> {
        self.same_person()?;
        let (dropped, workflows) = {
            let mut db = self.core.try_db()?;
            let tx = db.transaction()?;
            let owners = store::shared_owners(&tx, &self.person.id)?;
            for owner_id in &owners {
                store::forget_owner(&tx, owner_id)?;
            }
            store::clear_managed(&tx, &self.person.id)?;
            store::replace_org_policies(&tx, &self.person.id, &[], self.now)?;
            store::clear_telemetry(&tx, &self.person.id)?;
            let workflows = if owners.is_empty() { Default::default() } else { super::workflows::reconcile_shared(&tx)? };
            tx.commit()?;
            (!owners.is_empty(), workflows)
        };
        workflows.finish(self.core);
        crate::team_telemetry::wake(self.core);
        if dropped {
            self.core.events.publish(crate::events::CoreEvent::MemoryChanged {
                scope_key: bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE.to_string(),
            });
        }
        Ok(())
    }

    fn managed_gate(&mut self, me: &Me) -> Result<bool, PassError> {
        self.same_person()?;
        let Some(org_id) = me.person.managed_org_id.clone() else {
            let db = self.core.try_db()?;
            if store::clear_managed(&db, &self.person.id)? {
                self.changed = true;
            }
            return Ok(true);
        };
        let org = me.owners.iter().find(|owner| owner.kind == "org" && owner.org_id.as_deref() == Some(org_id.as_str()));
        if let Some(workos_id) = org.and_then(|owner| owner.workos_organization_id.clone()) {
            if self.person.organization_id.as_deref() != Some(workos_id.as_str()) {
                match self.auth.select_org(&self.person.id, &workos_id) {
                    OrgSession::Token(token) => {
                        self.token = token;
                        self.person.organization_id = Some(workos_id);
                    }
                    OrgSession::Unreachable => return Err(PassError::Unreachable),
                    OrgSession::Refused => return Err(PassError::SignInAgain),
                    OrgSession::SignedOut => return Err(PassError::PersonChanged),
                }
            }
        }
        let name = org.map_or_else(|| "your company".to_owned(), org_name);
        self.same_person()?;
        let db = self.core.try_db()?;
        Ok(store::record_managed(&db, &self.person.id, &org_id, &name, self.now)?)
    }

    fn hold(&mut self, collections: &[Arc<dyn Collection>]) -> Result<(), PassError> {
        self.same_person()?;
        let mut db = self.core.try_db()?;
        let (held, _) = store::held_collections(&db, &self.person.id, collections.iter().map(|collection| collection.name()))?;
        if !held.is_empty() {
            let tx = db.transaction()?;
            for name in &held {
                if store::collection_enabled(&tx, &self.person.id, name)? {
                    store::set_enabled(&tx, &self.person.id, name, false)?;
                    self.changed = true;
                }
                self.changed |= store::drop_personal_pending(&tx, &self.person.id, name)?;
            }
            tx.commit()?;
        }
        self.held = held;
        Ok(())
    }

    fn sync_owner(&mut self, owner: &Owner) -> Result<(), PassError> {
        match owner.kind.as_str() {
            "person" => {}
            "team" | "org" => return self.sync_shared(owner),
            _ => return Ok(()),
        }
        self.personal = true;
        self.shared = None;
        let mut active = Vec::new();
        let mut fresh = Vec::new();
        for collection in self.on.clone() {
            if self.held.contains(collection.name()) || !collection.records() {
                continue;
            }
            self.same_person()?;
            let cursor = {
                let db = self.core.try_db()?;
                let cursor = store::cursor(&db, &owner.id, collection.name())?;
                store::track(&db, &owner.id, &owner.kind, collection.name(), &self.person.id)?;
                cursor
            };
            match cursor {
                Some(cursor) if !cursor.enabled => continue,
                Some(cursor) if cursor.watermark.is_some() => self.gather(&owner.id, &collection, cursor.watermark)?,
                _ => fresh.push(collection.clone()),
            }
            active.push(collection);
        }
        if active.is_empty() {
            return Ok(());
        }
        let Some(caught_up) = self.pull(&owner.id, &active)? else { return Ok(()) };
        for collection in fresh.iter().filter(|collection| caught_up.contains(&collection.name())) {
            self.gather(&owner.id, collection, None)?;
        }
        self.push(&owner.id, &active)
    }

    fn sync_shared(&mut self, owner: &Owner) -> Result<(), PassError> {
        self.personal = false;
        self.shared = Some(owner.kind.clone());
        let policy = owner.org_id.as_ref().and_then(|org_id| self.policies.get(org_id)).cloned();
        let mut active = Vec::new();
        let mut forgot = false;
        if let Some(policy) = &policy {
            self.same_person()?;
            let mut db = self.core.try_db()?;
            let tx = db.transaction()?;
            for &name in &self.all_collections {
                if !policy.allows(name) {
                    forgot |= store::forget_owner_collection(&tx, &owner.id, name)?;
                }
            }
            tx.commit()?;
        }
        for collection in self.on.clone() {
            self.same_person()?;
            if !collection.records() || policy.as_ref().is_some_and(|policy| !policy.allows(collection.name())) {
                continue;
            }
            let enabled = {
                let db = self.core.try_db()?;
                store::track(&db, &owner.id, &owner.kind, collection.name(), &self.person.id)?;
                store::cursor(&db, &owner.id, collection.name())?.is_none_or(|cursor| cursor.enabled)
            };
            if enabled {
                active.push(collection);
            }
        }
        if forgot {
            self.changed = true;
            self.core.events.publish(crate::events::CoreEvent::MemoryChanged {
                scope_key: bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE.to_string(),
            });
        }
        if !active.is_empty() && self.pull(&owner.id, &active)?.is_none() {
            self.same_person()?;
            let workflows = {
                let mut db = self.core.try_db()?;
                let tx = db.transaction()?;
                store::forget_owner(&tx, &owner.id)?;
                let workflows = super::workflows::reconcile_shared(&tx)?;
                tx.commit()?;
                workflows
            };
            workflows.finish(self.core);
            self.changed = true;
            self.core.events.publish(crate::events::CoreEvent::MemoryChanged {
                scope_key: bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE.to_string(),
            });
        }
        self.shared = None;
        Ok(())
    }

    fn gather(&mut self, owner_id: &str, collection: &Arc<dyn Collection>, watermark: Option<String>) -> Result<(), PassError> {
        self.same_person()?;
        let mut db = self.core.try_db()?;
        let tx = db.transaction()?;
        self.gather_in(&tx, owner_id, collection, watermark)?;
        tx.commit()?;
        Ok(())
    }

    fn gather_in(&mut self, tx: &Transaction<'_>, owner_id: &str, collection: &Arc<dyn Collection>, watermark: Option<String>) -> Result<(), PassError> {
        let name = collection.name();
        let found = collection
            .changes_since(tx, watermark.as_deref().filter(|mark| !mark.is_empty()))
            .map_err(|error| PassError::Local(format!("Bridge could not read {name} changes: {error}")))?;
        for change in &found.changes {
            if let Some(problem) = refusal(name, change) {
                if let Some(queued) = store::queued(tx, owner_id, name, &change.record_id)? {
                    store::remove(tx, &queued.id)?;
                }
                store::mark_error(tx, &self.person.id, name, &problem)?;
                store::refuse_locally(tx, owner_id, name, &change.record_id, &problem)?;
                self.errored.insert(name);
                self.changed = true;
                continue;
            }
            store::clear_refusal(tx, owner_id, name, &change.record_id)?;
            self.changed |= queue_change(tx, owner_id, collection.as_ref(), change, self.now)?;
        }
        for refused in &found.refused {
            if let Some(queued) = store::queued(tx, owner_id, name, &refused.record_id)? {
                store::remove(tx, &queued.id)?;
            }
            store::mark_error(tx, &self.person.id, name, &refused.reason)?;
            store::refuse_locally(tx, owner_id, name, &refused.record_id, &refused.reason)?;
            self.errored.insert(name);
            self.changed = true;
        }
        let next = found.watermark.or(watermark).unwrap_or_default();
        store::set_watermark(tx, owner_id, name, &next)?;
        Ok(())
    }

    fn still_on(&self, active: &[Arc<dyn Collection>]) -> Result<Vec<Arc<dyn Collection>>, PassError> {
        in_pass(self.core, &self.person.id, active)
    }

    fn pull(&mut self, owner_id: &str, active: &[Arc<dyn Collection>]) -> Result<Option<Vec<&'static str>>, PassError> {
        let mut paging = active.to_vec();
        let mut stopped_early: BTreeSet<&'static str> = BTreeSet::new();
        for _ in 0..MAX_PAGES_PER_PASS {
            paging = self.still_on(&paging)?;
            if paging.is_empty() {
                return Ok(Some(Vec::new()));
            }
            let after = {
                let db = self.core.try_db()?;
                let mut lowest = u64::MAX;
                for collection in &paging {
                    lowest = lowest.min(store::cursor(&db, owner_id, collection.name())?.map_or(0, |cursor| cursor.last_seq));
                }
                lowest
            };
            let page = match self.call(|client, token, device| client.pull(token, device, owner_id, after)) {
                Ok(page) => page,
                Err(CallError::NotFound) => return Ok(None),
                Err(error) => return Err(error.into()),
            };
            self.same_person()?;
            paging = self.still_on(&paging)?;
            if paging.is_empty() {
                return Ok(Some(Vec::new()));
            }
            let deferred = self.apply_page(owner_id, &paging, &page)?;
            if !page.has_more || page.records.is_empty() {
                let caught_up = paging
                    .iter()
                    .map(|collection| collection.name())
                    .filter(|name| !stopped_early.contains(name))
                    .collect();
                return Ok(Some(caught_up));
            }
            if !deferred.is_empty() {
                stopped_early.extend(deferred.iter().copied());
                paging.retain(|collection| !deferred.contains(&collection.name()));
                if paging.is_empty() {
                    return Ok(Some(Vec::new()));
                }
            }
        }
        Ok(Some(Vec::new()))
    }

    fn apply_page(
        &mut self,
        owner_id: &str,
        active: &[Arc<dyn Collection>],
        page: &super::client::Page,
    ) -> Result<BTreeSet<&'static str>, PassError> {
        let mut db = self.core.try_db()?;
        let tx = db.transaction()?;
        if let Some(kind) = self.shared.clone() {
            let shared_wrote = apply_shared(&tx, owner_id, &kind, active, page)?;
            let workflows = if shared_wrote && active.iter().any(|collection| collection.name() == super::workflows::NAME) {
                super::workflows::reconcile_shared(&tx)?
            } else {
                Default::default()
            };
            tx.commit()?;
            drop(db);
            workflows.finish(self.core);
            if shared_wrote {
                self.changed = true;
                self.core.events.publish(crate::events::CoreEvent::MemoryChanged {
                    scope_key: bridge_protocol::messages::ACCOUNT_MEMORY_SCOPE.to_string(),
                });
            }
            return Ok(BTreeSet::new());
        }
        if self.personal {
            for collection in active {
                if let Some(store::Cursor { watermark: Some(mark), .. }) = store::cursor(&tx, owner_id, collection.name())? {
                    self.gather_in(&tx, owner_id, collection, Some(mark))?;
                }
            }
        }
        let applied = apply_records(&tx, owner_id, active, page);
        match applied {
            Ok(applied) => {
                for (name, reason) in &applied.refused {
                    store::mark_error(&tx, &self.person.id, name, reason)?;
                    self.errored.insert(name);
                    self.changed = true;
                }
                tx.commit()?;
                drop(db);
                self.changed |= !applied.wrote.is_empty();
                for collection in active.iter().filter(|collection| applied.wrote.contains(&collection.name())) {
                    collection.applied(self.core);
                }
                Ok(applied.deferred)
            }
            Err((name, error)) => {
                drop(tx);
                let message = format!("Bridge could not apply a {name} change from another device: {error}");
                store::mark_error(&db, &self.person.id, name, &message)?;
                self.errored.insert(name);
                Err(PassError::Local(message))
            }
        }
    }

    fn push(&mut self, owner_id: &str, active: &[Arc<dyn Collection>]) -> Result<(), PassError> {
        for _ in 0..MAX_PUSH_BATCHES {
            self.same_person()?;
            let active = self.still_on(active)?;
            let names: Vec<&str> = active.iter().map(|collection| collection.name()).collect();
            if names.is_empty() {
                break;
            }
            let rows = {
                let db = self.core.try_db()?;
                store::due(&db, owner_id, &names, self.now, PUSH_BATCH)?
            };
            if rows.is_empty() {
                break;
            }
            let stale = match self.push_rows(owner_id, &rows, false)? {
                Pushed::Gone => return Ok(()),
                Pushed::Stale(stale) => stale,
            };
            if stale.is_empty() {
                continue;
            }
            if self.pull(owner_id, &active)?.is_none() {
                return Ok(());
            }
            let still: Vec<&str> = self.still_on(&active)?.iter().map(|collection| collection.name()).collect();
            let retry: Vec<OutboxRow> = self.rebase(owner_id, &stale)?.into_iter().filter(|row| still.contains(&row.collection.as_str())).collect();
            if !retry.is_empty() {
                self.push_rows(owner_id, &retry, true)?;
            }
        }
        Ok(())
    }

    fn push_rows(&mut self, owner_id: &str, rows: &[OutboxRow], last_try: bool) -> Result<Pushed, PassError> {
        let changes: Vec<WireChange> = rows.iter().map(wire_change).collect();
        let results = match self.call(|client, token, device| client.push(token, device, owner_id, &changes)) {
            Ok(results) => results,
            Err(CallError::NotFound) => return Ok(Pushed::Gone),
            Err(error) => {
                self.back_off(rows)?;
                return Err(error.into());
            }
        };
        self.same_person()?;
        let mut db = self.core.try_db()?;
        let tx = db.transaction()?;
        let mut stale = Vec::new();
        for (row, result) in rows.iter().zip(&results) {
            match self.settle(&tx, owner_id, row, result)? {
                Settled::Stale(_) if last_try => store::back_off(&tx, &row.id, self.now + row_delay(row.attempt_count))?,
                Settled::Stale(rev) => stale.push((row.clone(), rev)),
                Settled::Done => {}
            }
        }
        tx.commit()?;
        Ok(Pushed::Stale(stale))
    }

    fn settle(&mut self, tx: &Transaction<'_>, owner_id: &str, row: &OutboxRow, result: &PushResult) -> Result<Settled, PassError> {
        match result.status.as_str() {
            "applied" => {
                let rev = result.rev.ok_or(PassError::Malformed)?;
                store::remove(tx, &row.id)?;
                store::set_record_rev(tx, owner_id, &row.collection, &row.record_id, rev, &row.hash())?;
                self.changed = true;
                Ok(Settled::Done)
            }
            "stale" => Ok(Settled::Stale(result.rev.unwrap_or(0))),
            "refused" => {
                let reason = result.reason.as_deref().unwrap_or("refused");
                store::park(tx, &row.id, reason)?;
                store::mark_error(tx, &self.person.id, &row.collection, &refused_message(&row.collection, reason))?;
                if let Some(name) = self.on.iter().map(|collection| collection.name()).find(|name| *name == row.collection) {
                    self.errored.insert(name);
                }
                self.changed = true;
                Ok(Settled::Done)
            }
            _ => Err(PassError::Malformed),
        }
    }

    fn rebase(&mut self, owner_id: &str, stale: &[(OutboxRow, u64)]) -> Result<Vec<OutboxRow>, PassError> {
        let db = self.core.try_db()?;
        let mut retry = Vec::new();
        for (row, cloud_rev) in stale {
            let Some(mut current) = store::queued(&db, owner_id, &row.collection, &row.record_id)? else { continue };
            if current.parked {
                continue;
            }
            let known = store::record_rev(&db, owner_id, &row.collection, &row.record_id)?.map_or(0, |rev| rev.rev);
            current.base_rev = known.max(*cloud_rev);
            store::set_base_rev(&db, &current.id, current.base_rev)?;
            retry.push(current);
        }
        Ok(retry)
    }

    fn back_off(&self, rows: &[OutboxRow]) -> Result<(), PassError> {
        let db = self.core.try_db()?;
        for row in rows {
            store::back_off(&db, &row.id, self.now + row_delay(row.attempt_count))?;
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), PassError> {
        self.same_person()?;
        let on = self.still_on(&self.on)?;
        let db = self.core.try_db()?;
        let switches = store::switches(&db, &self.person.id)?;
        for collection in &on {
            let name = collection.name();
            let parked = store::parked_count(&db, &self.person.id, name)?;
            let refused = store::refusal_count(&db, &self.person.id, name)?;
            let clear = !self.errored.contains(name) && parked == 0 && refused == 0;
            let current_error = switches.iter().find(|switch| switch.collection == name).and_then(|switch| switch.last_error.as_deref());
            if clear && current_error.is_some() {
                self.changed = true;
            }
            if !clear && !self.errored.contains(name) && parked == 0 && refused > 0 {
                if let Some(remaining) = store::any_refusal_reason(&db, &self.person.id, name)? {
                    if current_error != Some(remaining.as_str()) {
                        store::mark_error(&db, &self.person.id, name, &remaining)?;
                        self.changed = true;
                    }
                }
            }
            store::mark_synced(&db, &self.person.id, name, self.now, clear)?;
        }
        Ok(())
    }
}

enum Settled {
    Done,
    Stale(u64),
}

enum Pushed {
    Stale(Vec<(OutboxRow, u64)>),
    Gone,
}

fn row_delay(attempt: u32) -> chrono::Duration {
    let delay = backoff(attempt, ROW_BACKOFF_BASE, ROW_BACKOFF_CAP, jitter());
    chrono::Duration::from_std(delay).unwrap_or_else(|_| chrono::Duration::minutes(30))
}

fn wire_change(row: &OutboxRow) -> WireChange {
    let payload = row.payload_value();
    WireChange {
        collection: row.collection.clone(),
        id: row.record_id.clone(),
        scope_key: row.scope_key.clone(),
        schema_version: row.schema_version,
        deleted: payload.is_none(),
        payload,
        base_rev: row.base_rev,
    }
}

fn org_name(owner: &Owner) -> String {
    let name = owner.name.trim();
    if name.is_empty() { "your company".to_owned() } else { name.to_owned() }
}

pub(crate) fn refused_message(collection: &str, reason: &str) -> String {
    let why = match reason {
        "payload_too_large" => "it is larger than Bridge Cloud takes",
        "locked" => "your organization locked that record",
        "policy_collections_allowed" => "your organization does not allow syncing it",
        "policy_personal_sync" => "your organization turned off syncing for this account",
        "policy_about_me_memory" => "your organization does not allow syncing memories about you",
        "audit_required" => "Bridge Cloud does not accept changes to organization records yet",
        _ => "Bridge Cloud did not accept it",
    };
    format!("A {collection} change was not synced: {why}.")
}

fn refusal(collection: &str, change: &LocalChange) -> Option<String> {
    if !valid_record_id(&change.record_id) || !valid_scope_key(&change.scope_key) {
        return Some(format!("A {collection} change has an id or scope Bridge Cloud does not accept, so it was not sent."));
    }
    let payload = change.payload.as_ref()?;
    let text = payload.to_string();
    if text.len() > MAX_PAYLOAD_BYTES {
        return Some(format!("A {collection} change is larger than Bridge Cloud takes (64 KB), so it was not sent."));
    }
    let sanitized = crate::secret_interception::sanitize(&text);
    if !sanitized.interceptions.is_empty() || sanitized.text != text {
        return Some(format!("A {collection} change looked like it held a secret, so it was not sent."));
    }
    None
}

fn queue_change(db: &Connection, owner_id: &str, collection: &dyn Collection, change: &LocalChange, now: DateTime<Utc>) -> Result<bool, PassError> {
    let name = collection.name();
    let schema = collection.schema_version();
    let hash = store::fingerprint(&change.scope_key, change.payload.as_ref());
    let rev = store::record_rev(db, owner_id, name, &change.record_id)?;
    match store::queued(db, owner_id, name, &change.record_id)? {
        Some(queued) if !queued.parked && queued.hash() == hash => return Ok(false),
        Some(_) => {}
        None => {
            let echo = rev.as_ref().and_then(|rev| rev.synced_hash.as_deref()) == Some(hash.as_str());
            let never_synced_delete = rev.is_none() && change.payload.is_none();
            if echo || never_synced_delete {
                return Ok(false);
            }
        }
    }
    store::queue(
        db,
        &store::Queued {
            owner_id,
            collection: name,
            record_id: &change.record_id,
            scope_key: &change.scope_key,
            schema_version: schema,
            base_rev: rev.map_or(0, |rev| rev.rev),
            payload: change.payload.as_ref(),
        },
        now,
    )?;
    Ok(true)
}

fn apply_shared(tx: &Transaction<'_>, owner_id: &str, kind: &str, active: &[Arc<dyn Collection>], page: &super::client::Page) -> Result<bool, PassError> {
    let mut wrote = false;
    for record in &page.records {
        let Some(collection) = active.iter().find(|collection| collection.name() == record.collection) else { continue };
        let last_seq = store::cursor(tx, owner_id, collection.name())?.map_or(0, |cursor| cursor.last_seq);
        if record.seq <= last_seq {
            continue;
        }
        if record.deleted {
            store::drop_shared(tx, owner_id, &record.collection, &record.id)?;
        } else {
            store::put_shared(
                tx,
                &store::SharedRecord {
                    owner_id: owner_id.to_owned(),
                    owner_kind: kind.to_owned(),
                    collection: record.collection.clone(),
                    record_id: record.id.clone(),
                    scope_key: record.scope_key.clone(),
                    schema_version: record.schema_version,
                    rev: record.rev,
                    locked: record.locked,
                    payload: record.payload.clone(),
                    updated_at: record.updated_at.clone(),
                },
            )?;
        }
        wrote = true;
    }
    for collection in active {
        store::advance(tx, owner_id, collection.name(), page.next_after)?;
    }
    Ok(wrote)
}

#[derive(Default)]
struct PageApplied {
    wrote: Vec<&'static str>,
    refused: Vec<(&'static str, String)>,
    deferred: BTreeSet<&'static str>,
}

fn apply_records(
    tx: &Transaction<'_>,
    owner_id: &str,
    active: &[Arc<dyn Collection>],
    page: &super::client::Page,
) -> Result<PageApplied, (&'static str, String)> {
    let mut applied = PageApplied::default();
    let mut deferred_at: BTreeMap<&'static str, u64> = BTreeMap::new();
    for record in &page.records {
        let Some(collection) = active.iter().find(|collection| collection.name() == record.collection) else { continue };
        let name = collection.name();
        let last_seq = store::cursor(tx, owner_id, name)
            .map_err(|error| (name, error.to_string()))?
            .map_or(0, |cursor| cursor.last_seq);
        if record.seq <= last_seq {
            continue;
        }
        match apply_record(tx, owner_id, collection.as_ref(), record).map_err(|error| (name, error.to_string()))? {
            RecordApplied::Wrote if !applied.wrote.contains(&name) => applied.wrote.push(name),
            RecordApplied::Refused(reason) => applied.refused.push((name, reason)),
            RecordApplied::Deferred(reason) => {
                applied.refused.push((name, reason));
                deferred_at.entry(name).or_insert(record.seq);
                applied.deferred.insert(name);
            }
            RecordApplied::Wrote | RecordApplied::Shadowed => {}
        }
    }
    for collection in active {
        let name = collection.name();
        let next_seq = match deferred_at.get(name) {
            Some(&seq) => seq.saturating_sub(1),
            None => page.next_after,
        };
        store::advance(tx, owner_id, name, next_seq).map_err(|error| (name, error.to_string()))?;
    }
    Ok(applied)
}

enum RecordApplied {
    Wrote,
    Shadowed,
    Refused(String),
    Deferred(String),
}

fn apply_record(tx: &Transaction<'_>, owner_id: &str, collection: &dyn Collection, record: &super::client::WireRecord) -> Result<RecordApplied, BridgeError> {
    let name = collection.name();
    let payload = (!record.deleted).then_some(&record.payload);
    let hash = store::fingerprint(&record.scope_key, payload);
    if let Some(queued) = store::queued(tx, owner_id, name, &record.id)? {
        let landed = queued.hash() == hash;
        if landed || queued.parked {
            store::remove(tx, &queued.id)?;
        }
        if !queued.parked || landed {
            store::set_record_rev(tx, owner_id, name, &record.id, record.rev, &hash)?;
            return Ok(RecordApplied::Shadowed);
        }
    }
    if let Some(known) = store::record_rev(tx, owner_id, name, &record.id)? {
        if known.rev > record.rev || (known.rev == record.rev && known.synced_hash.as_deref() == Some(hash.as_str())) {
            return Ok(RecordApplied::Shadowed);
        }
    }
    store::clear_refusal(tx, owner_id, name, &record.id)?;
    let applied = match payload {
        Some(payload) => collection.apply_record(
            tx,
            &PulledRecord {
                record_id: &record.id,
                scope_key: &record.scope_key,
                schema_version: record.schema_version,
                rev: record.rev,
                payload,
            },
        )?,
        None => collection.apply_tombstone(tx, &record.id)?,
    };
    match applied {
        Applied::Done => {
            store::set_record_rev(tx, owner_id, name, &record.id, record.rev, &hash)?;
            Ok(RecordApplied::Wrote)
        }
        Applied::Refused(reason) => Ok(RecordApplied::Refused(reason)),
        Applied::Deferred(reason) => Ok(RecordApplied::Deferred(reason)),
    }
}
