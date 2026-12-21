//! Team and organization skills on this Mac (#1483 Part B): what a shared
//! skill looks like next to the harnesses' skill folders, installing one,
//! rolling it back or removing it, and the bundle a person shares from one of
//! their Personal skills. The HTTP is `crate::shared_skills`.
//!
//! A shared skill is another person's files written into a harness's skill
//! folder, so everything the cloud sends is checked again here before a byte
//! is written: the folder name, every path, the file count and size. An
//! install writes into a fresh folder next to the destination and renames it
//! into place; it never follows or writes a symlink and never marks a file
//! executable. It never replaces a folder Bridge did not install.

use super::{
    collect_skill_files, description_of, read_description, read_receipt, receipt_path,
    remember_consent, take_consent, validate_targets, write_receipt, CommunitySkill,
    PersonalSkill, ReceiptRead, SkillAction, SkillActionResult, SkillConsent, SkillPreview,
    SkillProvider, SkillProviderState, SkillReceipt, CONSENT_TTL_SECONDS,
};
use crate::BridgeError;
use bridge_protocol::messages as wire;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use uuid::Uuid;

/// What a shared skill's id starts with: `shared:<ownerId>:<recordId>`.
pub(crate) const SHARED_PREFIX: &str = "shared:";
pub(crate) const MAX_FILES: usize = 64;
pub(crate) const MAX_BYTES: u64 = 512 * 1024;
const MAX_PATH: usize = 200;
const MAX_SEGMENTS: usize = 8;
const MAX_NAME: usize = 80;
const MAX_DESCRIPTION: usize = 1024;
/// Files and folders a Personal skill's folder may hold before Bridge stops
/// reading it, and how many left-out entries the preview lists.
const MAX_ENTRIES: usize = 2048;
const MAX_LEFT_OUT: usize = 100;
/// How much of a file too large to fit Bridge reads to tell text from binary.
const PEEK_BYTES: usize = 8 * 1024;
const ALL_PROVIDERS: [SkillProvider; 3] = [SkillProvider::Codex, SkillProvider::Claude, SkillProvider::OpenCode];
/// Where the copy an update replaced is kept for rollback, under the store.
const ROLLBACK_DIR: &str = "shared-rollback";
/// What the install dialog says of every shared skill.
pub(crate) const UNREVIEWED: &str = "Written by a teammate. Bridge has not reviewed it.";
const INSTALLER: &str = "Bridge";

/// Where an installed shared skill came from, kept in its receipt.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SharedReceipt {
    pub owner_id: String,
    pub record_id: String,
    pub rev: u64,
    pub version: u32,
    pub name: String,
    /// The copy an update replaced, kept for rollback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<PreviousCopy>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreviousCopy {
    pub rev: u64,
    pub version: u32,
}

/// A skill as Bridge Cloud answers it (snake_case). The list leaves `files`
/// out; reading one skill fills it.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct CloudSkill {
    pub id: String,
    pub owner_id: String,
    pub name: String,
    pub slug: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub harnesses: Vec<String>,
    pub author_person_id: String,
    #[serde(default)]
    pub author_name: Option<String>,
    pub version: u32,
    pub rev: u64,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub file_count: u32,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub files: Vec<wire::SharedSkillFile>,
    /// Set on a skill read with its files while its organization has shared
    /// skills off (an admin may still read it): it is not installed.
    #[serde(default)]
    pub disabled: bool,
}

impl CloudSkill {
    fn providers(&self) -> Vec<SkillProvider> {
        let mut providers = Vec::new();
        for harness in &self.harnesses {
            if let Some(provider) = provider_of(harness) {
                if !providers.contains(&provider) {
                    providers.push(provider);
                }
            }
        }
        providers
    }
}

/// What a consent remembers for a shared skill or a publish.
#[derive(Clone, Debug)]
pub(crate) enum Plan {
    /// Install or update: exactly the files the preview showed.
    Install(Box<CloudSkill>),
    /// Roll back or remove: only what Bridge installed. No cloud call.
    Local { owner_id: String, record_id: String },
    /// Share a Personal skill: exactly the body the preview listed.
    Publish(PublishPlan),
}

#[derive(Clone, Debug)]
pub(crate) struct PublishPlan {
    /// Who previewed it: a publish goes out only as that person.
    pub person_id: String,
    pub owner_id: String,
    pub body: Value,
    /// The person's own earlier copy on that owner, `(record id, rev)`: a
    /// publish then updates it.
    pub update: Option<(String, u64)>,
}

/// A Personal skill's folder made ready to share.
#[derive(Clone, Debug)]
pub(crate) struct Bundle {
    pub name: String,
    pub slug: String,
    pub description: String,
    pub harnesses: Vec<SkillProvider>,
    pub files: Vec<wire::SharedSkillFile>,
    pub left_out: Vec<wire::SharedSkillLeftOut>,
}

impl Bundle {
    pub fn bytes(&self) -> u64 {
        self.files.iter().map(|file| file.text.len() as u64).sum()
    }
}

pub(crate) fn is_shared_id(id: &str) -> bool {
    id.starts_with(SHARED_PREFIX)
}

pub(crate) fn shared_id(owner_id: &str, record_id: &str) -> String {
    format!("{SHARED_PREFIX}{owner_id}:{record_id}")
}

/// `(owner id, record id)` of a `shared:` id whose parts are plain ids.
pub(crate) fn parse_shared_id(id: &str) -> Option<(String, String)> {
    let (owner, record) = id.strip_prefix(SHARED_PREFIX)?.split_once(':')?;
    (plain_id(owner) && plain_id(record)).then(|| (owner.to_owned(), record.to_owned()))
}

fn plain_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn provider_of(harness: &str) -> Option<SkillProvider> {
    match harness {
        "claude" => Some(SkillProvider::Claude),
        "codex" => Some(SkillProvider::Codex),
        "opencode" => Some(SkillProvider::OpenCode),
        _ => None,
    }
}

fn harness_key(provider: SkillProvider) -> &'static str {
    match provider {
        SkillProvider::Claude => "claude",
        SkillProvider::Codex => "codex",
        SkillProvider::OpenCode => "opencode",
    }
}

fn harness_label(provider: SkillProvider) -> &'static str {
    match provider {
        SkillProvider::Claude => "Claude",
        SkillProvider::Codex => "Codex",
        SkillProvider::OpenCode => "OpenCode",
    }
}

fn wire_provider(provider: SkillProvider) -> wire::SkillProvider {
    match provider {
        SkillProvider::Claude => wire::SkillProvider::Claude,
        SkillProvider::Codex => wire::SkillProvider::Codex,
        SkillProvider::OpenCode => wire::SkillProvider::OpenCode,
    }
}

/// A folder name the cloud accepts as a slug.
pub(crate) fn valid_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// One part of a path. Hidden names (`.env`, `.git`) are refused: a Mac
/// never shares one, so a skill that holds one did not come from Bridge.
fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && !segment.starts_with('.')
        && segment.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// A relative `/`-separated path that stays inside the skill's folder.
pub(crate) fn valid_path(path: &str) -> bool {
    path.len() <= MAX_PATH
        && !path.starts_with('/')
        && !path.contains('\\')
        && path.split('/').count() <= MAX_SEGMENTS
        && path.split('/').all(valid_segment)
}

/// Every check an install makes before writing anything. One bad file
/// refuses the whole skill.
pub(crate) fn check_files(files: &[wire::SharedSkillFile]) -> Result<(), String> {
    if files.is_empty() || files.len() > MAX_FILES {
        return Err(format!("A shared skill holds 1 to {MAX_FILES} files; this one has {}.", files.len()));
    }
    let bytes: u64 = files.iter().map(|file| file.text.len() as u64).sum();
    if bytes > MAX_BYTES {
        return Err("This shared skill is larger than 512 KB, so Bridge will not install it.".into());
    }
    let mut seen = HashSet::new();
    for file in files {
        if !valid_path(&file.path) {
            return Err(format!("This shared skill has a file path Bridge will not write: {}", printable(&file.path)));
        }
        if file.text.contains('\0') {
            return Err(format!("{} is not a text file.", file.path));
        }
        if !seen.insert(file.path.to_lowercase()) {
            return Err(format!("This shared skill names {} twice.", file.path));
        }
    }
    // A path may not be both a file and a folder: `a` and `a/b`.
    for file in files {
        let lower = file.path.to_lowercase();
        for (index, _) in lower.match_indices('/') {
            if seen.contains(&lower[..index]) {
                return Err(format!("This shared skill uses {} as both a file and a folder.", &file.path[..index]));
            }
        }
    }
    if !files.iter().any(|file| file.path == "SKILL.md") {
        return Err("This shared skill has no SKILL.md at the top.".into());
    }
    Ok(())
}

fn printable(text: &str) -> String {
    text.chars().filter(|character| !character.is_control()).take(120).collect()
}

fn rollback_copy(store: &Path, provider: SkillProvider, slug: &str) -> PathBuf {
    store.join(ROLLBACK_DIR).join(provider.agent_name()).join(slug)
}

/// The receipt Bridge wrote for this shared skill, if any. A receipt for
/// anything else under that folder name is why it is blocked.
enum Ownership {
    Ours(SharedReceipt),
    Free,
    Blocked(String),
}

fn ownership(id: &str, slug: &str, provider: SkillProvider, home: &Path, store: &Path) -> Ownership {
    let label = harness_label(provider);
    match read_receipt(store, provider, slug) {
        ReceiptRead::Valid(receipt) if receipt.skill_id == id => match receipt.shared.clone() {
            Some(shared) => Ownership::Ours(shared),
            None => Ownership::Blocked(format!("Bridge's record of {slug} for {label} is incomplete. Remove {} and retry.", receipt_path(store, provider, slug).display())),
        },
        ReceiptRead::Valid(receipt) if receipt.shared.is_some() => {
            Ownership::Blocked(format!("Another shared skill named {slug} is installed for {label}. Remove it first."))
        }
        ReceiptRead::Valid(_) => Ownership::Blocked(format!("A community skill named {slug} is installed for {label}. Remove it first.")),
        ReceiptRead::Corrupt(error) => Ownership::Blocked(error),
        ReceiptRead::Missing => {
            if fs::symlink_metadata(provider.skill_root(home).join(slug)).is_ok() {
                Ownership::Blocked(format!("A personal skill named {slug} already exists for {label}. Bridge will not overwrite it."))
            } else {
                Ownership::Free
            }
        }
    }
}

fn install_state(skill: &CloudSkill, provider: SkillProvider, home: &Path, store: &Path) -> wire::SharedSkillInstall {
    let id = shared_id(&skill.owner_id, &skill.id);
    let mut state = wire::SharedSkillInstall {
        provider: wire_provider(provider),
        installed: false,
        installed_version: None,
        update_available: false,
        rollback_available: false,
        blocked: None,
    };
    if !valid_slug(&skill.slug) {
        state.blocked = Some("This skill's name cannot be used as a folder name.".into());
        return state;
    }
    match ownership(&id, &skill.slug, provider, home, store) {
        Ownership::Ours(shared) => {
            let folder = provider.skill_root(home).join(&skill.slug);
            let kind = fs::symlink_metadata(&folder).ok().map(|metadata| metadata.file_type());
            if kind.is_some_and(|kind| !kind.is_dir()) {
                state.blocked = Some(format!("{} is not a folder Bridge made, so Bridge leaves it alone.", folder.display()));
                return state;
            }
            let on_disk = kind.is_some()
                && fs::symlink_metadata(folder.join("SKILL.md")).is_ok_and(|metadata| metadata.file_type().is_file());
            state.installed = on_disk;
            state.installed_version = on_disk.then_some(shared.version);
            state.update_available = on_disk && shared.rev < skill.rev;
            // Only an update leaves an earlier version to go back to; a first
            // install offers Remove instead.
            state.rollback_available =
                on_disk && shared.previous.is_some() && rollback_copy(store, provider, &skill.slug).is_dir();
        }
        Ownership::Free => {}
        Ownership::Blocked(reason) => state.blocked = Some(reason),
    }
    state
}

/// Whether Bridge's receipt for `slug` under `provider` is this shared skill's.
fn has_receipt(id: &str, slug: &str, provider: SkillProvider, store: &Path) -> bool {
    matches!(read_receipt(store, provider, slug), ReceiptRead::Valid(receipt) if receipt.skill_id == id && receipt.shared.is_some())
}

/// A cloud skill as the Skills page lists it. A harness the author dropped
/// still shows while Bridge's copy is installed for it, so it can be removed;
/// it is never offered an update it would refuse.
pub(crate) fn view(skill: &CloudSkill, me: &str, home: &Path, store: &Path) -> wire::SharedSkill {
    let id = shared_id(&skill.owner_id, &skill.id);
    let offered = skill.providers();
    let mut installs = offered.iter().map(|provider| install_state(skill, *provider, home, store)).collect::<Vec<_>>();
    for provider in ALL_PROVIDERS {
        if offered.contains(&provider) || !valid_slug(&skill.slug) || !has_receipt(&id, &skill.slug, provider, store) {
            continue;
        }
        let mut state = install_state(skill, provider, home, store);
        // Only to remove what is there, or say why it cannot be: a dropped
        // harness is never offered an install or an update.
        if state.installed || state.blocked.is_some() {
            state.update_available = false;
            installs.push(state);
        }
    }
    wire::SharedSkill {
        id: shared_id(&skill.owner_id, &skill.id),
        record_id: skill.id.clone(),
        owner_id: skill.owner_id.clone(),
        name: skill.name.clone(),
        slug: skill.slug.clone(),
        description: skill.description.clone(),
        harnesses: offered.into_iter().map(wire_provider).collect(),
        author_person_id: skill.author_person_id.clone(),
        author_name: skill.author_name.clone(),
        mine: skill.author_person_id == me,
        version: skill.version,
        rev: skill.rev,
        updated_at: skill.updated_at.clone(),
        file_count: skill.file_count,
        bytes: skill.bytes,
        installs,
    }
}

/// Every shared skill Bridge installed on this Mac, from its receipts alone,
/// as the Personal list shows it: it stays removable after it left its page,
/// its organization turned shared skills off, or Bridge Cloud is out of reach.
pub(crate) fn installed_skills(home: &Path, store: &Path) -> Vec<PersonalSkill> {
    let mut found: Vec<PersonalSkill> = Vec::new();
    for provider in ALL_PROVIDERS {
        let Ok(entries) = fs::read_dir(store.join("receipts").join(provider.agent_name())) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(slug) = name.strip_suffix(".json").filter(|slug| valid_slug(slug)) else { continue };
            let ReceiptRead::Valid(receipt) = read_receipt(store, provider, slug) else { continue };
            let Some(shared) = receipt.shared else { continue };
            let folder = provider.skill_root(home).join(slug);
            if !fs::symlink_metadata(&folder).is_ok_and(|metadata| metadata.file_type().is_dir()) {
                continue;
            }
            match found.iter_mut().find(|skill| skill.id == receipt.skill_id) {
                Some(skill) => skill.providers.push(provider),
                None => found.push(PersonalSkill {
                    id: receipt.skill_id.clone(),
                    name: shared.name.clone(),
                    description: read_description(&folder.join("SKILL.md")),
                    providers: vec![provider],
                    source: format!("Shared skill, version {}, installed by Bridge", shared.version),
                }),
            }
        }
    }
    found
}

/// A Markdown file that does not start like a script. Anything else could be
/// run by an agent: Bridge does not guess which extensions are safe.
fn plain_markdown(file: &wire::SharedSkillFile) -> bool {
    let extension = file.path.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase());
    matches!(extension.as_deref(), Some("md" | "markdown")) && !file.text.trim_start().starts_with("#!")
}

/// What the install preview says a shared skill's files can do. Even a
/// Markdown-only skill is instructions an agent follows, commands included.
fn access_summary(files: &[wire::SharedSkillFile]) -> String {
    if files.is_empty() {
        return "Only the copy Bridge installed on this Mac".into();
    }
    let others = files.iter().filter(|file| !plain_markdown(file)).map(|file| file.path.as_str()).collect::<Vec<_>>();
    match others.len() {
        0 => "Markdown only, but its instructions can still ask an agent to run commands".into(),
        count => {
            let named = others.iter().take(3).copied().collect::<Vec<_>>().join(", ");
            let more = if count > 3 { format!(" and {} more", count - 3) } else { String::new() };
            format!("Includes files an agent may run: {named}{more}")
        }
    }
}

/// The preview's skill card for a shared skill, in the community card's shape.
fn card(skill: &CloudSkill, home: &Path, store: &Path) -> CommunitySkill {
    let providers = skill.providers();
    CommunitySkill {
        id: shared_id(&skill.owner_id, &skill.id),
        slug: skill.slug.clone(),
        name: skill.name.clone(),
        description: skill.description.clone(),
        source: skill.author_name.clone().unwrap_or_else(|| "A teammate".into()),
        source_url: String::new(),
        pinned_ref: format!("version {}", skill.version),
        installs: 0,
        official: false,
        compatibility: providers.clone(),
        file_count: if skill.files.is_empty() { skill.file_count as usize } else { skill.files.len() },
        permissions: vec![access_summary(&skill.files)],
        risk: "unreviewed".into(),
        risk_summary: UNREVIEWED.into(),
        categories: Vec::new(),
        provider_states: providers
            .into_iter()
            .map(|provider| {
                let state = install_state(skill, provider, home, store);
                SkillProviderState {
                    provider,
                    installed: state.installed,
                    managed: state.installed,
                    installed_ref: state.installed_version.map(|version| format!("version {version}")),
                    update_available: state.update_available,
                    rollback_available: state.rollback_available,
                    receipt_error: state.blocked,
                }
            })
            .collect(),
    }
}

/// Preview installing or updating a shared skill read from the cloud with its
/// files. The consent keeps those files; the execute writes exactly them.
pub(crate) fn preview_install(
    skill: CloudSkill,
    targets: &[SkillProvider],
    home: &Path,
    store: &Path,
    consents: &Mutex<HashMap<String, SkillConsent>>,
) -> Result<SkillPreview, BridgeError> {
    let targets = validate_targets(targets)?;
    if skill.disabled {
        return Err(BridgeError::Invalid("Your organization turned shared skills off, so Bridge will not install this one.".into()));
    }
    if !valid_slug(&skill.slug) {
        return Err(BridgeError::Invalid("This skill's name cannot be used as a folder name, so Bridge will not install it.".into()));
    }
    check_files(&skill.files).map_err(BridgeError::Invalid)?;
    let providers = skill.providers();
    let mut changes = Vec::new();
    for target in &targets {
        if !providers.contains(target) {
            return Err(BridgeError::Invalid(format!("{} is not shared for {}.", skill.name, harness_label(*target))));
        }
        let state = install_state(&skill, *target, home, store);
        if let Some(reason) = state.blocked {
            return Err(BridgeError::Invalid(reason));
        }
        let folder = target.skill_root(home).join(&skill.slug);
        changes.push(match state.installed_version {
            Some(version) => format!(
                "Replace {}'s version {version} in {} with version {}, and keep version {version} for rollback",
                harness_label(*target),
                folder.display(),
                skill.version
            ),
            None => format!("Write {} files to {}", skill.files.len(), folder.display()),
        });
    }
    let detail = wire::SharedSkillDetail {
        owner_id: skill.owner_id.clone(),
        record_id: skill.id.clone(),
        author_name: skill.author_name.clone(),
        version: skill.version,
        rev: skill.rev,
        files: skill.files.clone(),
    };
    let card = card(&skill, home, store);
    let expires_at = Utc::now().timestamp() + CONSENT_TTL_SECONDS;
    let confirmation_id = remember_consent(
        consents,
        SkillConsent {
            skill_id: card.id.clone(),
            action: SkillAction::Install,
            targets: targets.clone(),
            pinned_ref: format!("rev-{}", skill.rev),
            expires_at,
            plan: Some(Box::new(Plan::Install(Box::new(skill)))),
        },
    );
    Ok(SkillPreview {
        confirmation_id,
        expires_at: super::expiry_text(expires_at),
        action: SkillAction::Install,
        skill: card,
        targets,
        changes,
        installer: INSTALLER,
        shared: Some(detail),
    })
}

/// Preview rolling back or removing a shared skill Bridge installed. Reads
/// only the receipts, so it works with Bridge Cloud out of reach and after
/// the skill left its team's page.
pub(crate) fn preview_local(
    owner_id: &str,
    record_id: &str,
    action: SkillAction,
    targets: &[SkillProvider],
    home: &Path,
    store: &Path,
    consents: &Mutex<HashMap<String, SkillConsent>>,
) -> Result<SkillPreview, BridgeError> {
    if action == SkillAction::Install {
        return Err(BridgeError::Invalid("Installing a shared skill needs Bridge Cloud.".into()));
    }
    let targets = validate_targets(targets)?;
    let id = shared_id(owner_id, record_id);
    let mut shown: Option<(String, SharedReceipt)> = None;
    let mut changes = Vec::new();
    for target in &targets {
        let (slug, shared) = installed_receipt(&id, *target, store).ok_or_else(|| {
            BridgeError::Invalid(format!("Bridge did not install this skill for {}.", harness_label(*target)))
        })?;
        // `rollback` uninstalls when the kept copy is gone, so say that.
        let previous = shared.previous.filter(|_| rollback_copy(store, *target, &slug).is_dir());
        changes.push(match (action, previous) {
            (SkillAction::Rollback, Some(previous)) => format!(
                "Put back {}'s version {} of {} in place of version {}",
                harness_label(*target),
                previous.version,
                shared.name,
                shared.version
            ),
            (SkillAction::Rollback, None) => format!(
                "Remove {}'s copy of {}: there is no earlier version to put back",
                harness_label(*target),
                shared.name
            ),
            _ => format!("Remove only the copy Bridge installed for {}", harness_label(*target)),
        });
        shown.get_or_insert((slug, shared));
    }
    let (slug, shared) = shown.ok_or_else(|| BridgeError::Invalid("Choose at least one skill provider".into()))?;
    let skill = CloudSkill {
        id: record_id.to_owned(),
        owner_id: owner_id.to_owned(),
        name: shared.name.clone(),
        slug,
        description: String::new(),
        harnesses: targets.iter().map(|target| harness_key(*target).to_owned()).collect(),
        author_person_id: String::new(),
        author_name: None,
        version: shared.version,
        rev: shared.rev,
        updated_at: String::new(),
        file_count: 0,
        bytes: 0,
        files: Vec::new(),
        disabled: false,
    };
    let card = card(&skill, home, store);
    let expires_at = Utc::now().timestamp() + CONSENT_TTL_SECONDS;
    let confirmation_id = remember_consent(
        consents,
        SkillConsent {
            skill_id: id,
            action,
            targets: targets.clone(),
            pinned_ref: format!("rev-{}", shared.rev),
            expires_at,
            plan: Some(Box::new(Plan::Local { owner_id: owner_id.to_owned(), record_id: record_id.to_owned() })),
        },
    );
    Ok(SkillPreview {
        confirmation_id,
        expires_at: super::expiry_text(expires_at),
        action,
        skill: card,
        targets,
        changes,
        installer: INSTALLER,
        shared: None,
    })
}

/// The folder name and receipt of the shared skill `id` installed for
/// `provider`, found by its receipt.
fn installed_receipt(id: &str, provider: SkillProvider, store: &Path) -> Option<(String, SharedReceipt)> {
    let folder = store.join("receipts").join(provider.agent_name());
    for entry in fs::read_dir(folder).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(slug) = name.strip_suffix(".json") else { continue };
        if !valid_slug(slug) {
            continue;
        }
        if let ReceiptRead::Valid(receipt) = read_receipt(store, provider, slug) {
            if receipt.skill_id == id {
                return receipt.shared.map(|shared| (slug.to_owned(), shared));
            }
        }
    }
    None
}

/// Carry out a confirmed shared-skill change.
pub(crate) fn execute(
    plan: Plan,
    action: SkillAction,
    targets: &[SkillProvider],
    home: &Path,
    store: &Path,
) -> Result<Vec<SkillActionResult>, BridgeError> {
    let run = |provider: SkillProvider| -> Result<String, BridgeError> {
        match (&plan, action) {
            (Plan::Install(skill), SkillAction::Install) => install(skill, provider, home, store),
            (Plan::Local { owner_id, record_id }, SkillAction::Rollback) => {
                rollback(&shared_id(owner_id, record_id), provider, home, store)
            }
            (Plan::Local { owner_id, record_id }, SkillAction::Uninstall) => {
                uninstall(&shared_id(owner_id, record_id), provider, home, store)
            }
            _ => Err(BridgeError::Invalid("That confirmation is not for this change.".into())),
        }
    };
    if matches!(plan, Plan::Publish(_)) {
        return Err(BridgeError::Invalid("That confirmation is for sharing a skill, not changing one on this Mac.".into()));
    }
    Ok(targets
        .iter()
        .map(|provider| match run(*provider) {
            Ok(message) => SkillActionResult { provider: *provider, action, success: true, message, error: None },
            Err(error) => SkillActionResult {
                provider: *provider,
                action,
                success: false,
                message: "Skill change failed".into(),
                error: Some(error.to_string()),
            },
        })
        .collect())
}

/// Write `files` into a new folder `folder`, which must not exist yet.
fn write_tree(folder: &Path, files: &[wire::SharedSkillFile]) -> Result<(), BridgeError> {
    fs::create_dir(folder)?;
    for file in files {
        if !valid_path(&file.path) {
            return Err(BridgeError::Invalid(format!("Bridge will not write {}", printable(&file.path))));
        }
        let target = file.path.split('/').fold(folder.to_path_buf(), |path, segment| path.join(segment));
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o644);
        options.open(&target)?.write_all(file.text.as_bytes())?;
    }
    Ok(())
}

/// Copy regular files and folders from `from` into a new folder `to`.
/// Symlinks are skipped.
fn copy_tree(from: &Path, to: &Path, depth: usize) -> Result<(), BridgeError> {
    if depth > 16 {
        return Ok(());
    }
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)?.flatten() {
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_tree(&entry.path(), &target, depth + 1)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Remove a temporary or rollback folder on a path where the change already
/// failed or finished. A leftover is a hidden folder and harmless, so a
/// failure is only logged.
fn tidy(path: &Path) {
    if let Err(error) = remove_any(path) {
        eprintln!("bridge: could not remove {}: {error}", path.display());
    }
}

/// Remove whatever is at `path`, without following a symlink.
fn remove_any(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn temporary(root: &Path, slug: &str, kind: &str) -> PathBuf {
    root.join(format!(".{slug}.bridge-{kind}-{}", Uuid::new_v4().simple()))
}

/// The renames one change made, so a later step that fails puts every folder
/// back where it was. Every rename stays inside one folder, so on one volume.
/// Copies are made before the first rename; nothing is deleted until the
/// receipt is written.
#[derive(Default)]
struct Moves(Vec<(PathBuf, PathBuf)>);

impl Moves {
    fn rename(&mut self, from: &Path, to: &Path) -> Result<(), BridgeError> {
        fs::rename(from, to)?;
        self.0.push((from.to_path_buf(), to.to_path_buf()));
        Ok(())
    }

    /// Move `path` out of the way to `aside` when it exists.
    fn set_aside(&mut self, path: &Path, aside: PathBuf) -> Result<Option<PathBuf>, BridgeError> {
        if fs::symlink_metadata(path).is_err() {
            return Ok(None);
        }
        self.rename(path, &aside)?;
        Ok(Some(aside))
    }

    fn undo(self) {
        for (from, to) in self.0.into_iter().rev() {
            if let Err(error) = fs::rename(&to, &from) {
                eprintln!("bridge: could not put {} back: {error}", from.display());
            }
        }
    }
}

/// Run the renames and receipt write of one change; on any failure undo the
/// renames and remove what was staged.
fn commit(staged: &[&Path], change: impl FnOnce(&mut Moves) -> Result<(), BridgeError>) -> Result<(), BridgeError> {
    let mut moves = Moves::default();
    if let Err(error) = change(&mut moves) {
        moves.undo();
        for path in staged {
            tidy(path);
        }
        return Err(error);
    }
    Ok(())
}

/// A fresh hidden folder next to `path`, for a copy that later renames onto it.
fn beside(path: &Path, kind: &str) -> Result<PathBuf, BridgeError> {
    let parent = path.parent().ok_or_else(|| BridgeError::Invalid("Bridge has no folder for that copy.".into()))?;
    fs::create_dir_all(parent)?;
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(temporary(parent, &name, kind))
}

/// Copy `from` into a new folder next to `to`.
fn copy_beside(from: &Path, to: &Path) -> Result<PathBuf, BridgeError> {
    let staged = beside(to, "copy")?;
    if let Err(error) = copy_tree(from, &staged, 0) {
        tidy(&staged);
        return Err(error);
    }
    Ok(staged)
}

fn install(skill: &CloudSkill, provider: SkillProvider, home: &Path, store: &Path) -> Result<String, BridgeError> {
    let id = shared_id(&skill.owner_id, &skill.id);
    if !valid_slug(&skill.slug) {
        return Err(BridgeError::Invalid("This skill's name cannot be used as a folder name.".into()));
    }
    check_files(&skill.files).map_err(BridgeError::Invalid)?;
    let earlier = match ownership(&id, &skill.slug, provider, home, store) {
        Ownership::Ours(shared) => Some(shared),
        Ownership::Free => None,
        Ownership::Blocked(reason) => return Err(BridgeError::Invalid(format!("{reason} Nothing was written."))),
    };
    let root = provider.skill_root(home);
    let destination = root.join(&skill.slug);
    let there = fs::symlink_metadata(&destination).ok();
    if there.as_ref().is_some_and(|metadata| !metadata.file_type().is_dir()) || (earlier.is_none() && there.is_some()) {
        return Err(BridgeError::Invalid(format!("{} is not a folder Bridge made, so it was left alone.", destination.display())));
    }
    // A receipt whose folder was deleted is a fresh install: nothing to keep.
    let earlier = earlier.filter(|_| there.is_some());
    // An update keeps what it replaces for rollback; the same revision again
    // keeps the earlier rollback copy.
    let updates = earlier.as_ref().is_some_and(|shared| shared.rev != skill.rev);
    let previous = match &earlier {
        Some(shared) if updates => Some(PreviousCopy { rev: shared.rev, version: shared.version }),
        Some(shared) => shared.previous,
        None => None,
    };
    let rollback = rollback_copy(store, provider, &skill.slug);
    fs::create_dir_all(&root)?;
    let staging = temporary(&root, &skill.slug, "new");
    if let Err(error) = write_tree(&staging, &skill.files) {
        tidy(&staging);
        return Err(error);
    }
    let kept = if updates {
        match copy_beside(&destination, &rollback) {
            Ok(kept) => Some(kept),
            Err(error) => {
                tidy(&staging);
                return Err(error);
            }
        }
    } else {
        None
    };
    let receipt = SkillReceipt {
        skill_id: id,
        source: format!("shared:{}", skill.owner_id),
        current_ref: format!("rev-{}", skill.rev),
        previous_ref: previous.map(|copy| format!("rev-{}", copy.rev)),
        installed_at: Utc::now().to_rfc3339(),
        shared: Some(SharedReceipt {
            owner_id: skill.owner_id.clone(),
            record_id: skill.id.clone(),
            rev: skill.rev,
            version: skill.version,
            name: skill.name.clone(),
            previous,
        }),
    };
    let staged = [Some(staging.as_path()), kept.as_deref()].into_iter().flatten().collect::<Vec<_>>();
    let mut leftovers = Vec::new();
    commit(&staged, |moves| {
        leftovers.extend(moves.set_aside(&destination, temporary(&root, &skill.slug, "old"))?);
        moves.rename(&staging, &destination)?;
        // An update replaces the rollback copy; a fresh install drops a stale one.
        if updates || earlier.is_none() {
            leftovers.extend(moves.set_aside(&rollback, beside(&rollback, "old")?)?);
        }
        if let Some(kept) = &kept {
            moves.rename(kept, &rollback)?;
        }
        write_receipt(store, provider, &skill.slug, &receipt)
    })?;
    for path in &leftovers {
        tidy(path);
    }
    Ok(if updates {
        format!("Updated {} for {} to version {}", skill.name, harness_label(provider), skill.version)
    } else {
        format!("Installed {} for {}", skill.name, harness_label(provider))
    })
}

fn rollback(id: &str, provider: SkillProvider, home: &Path, store: &Path) -> Result<String, BridgeError> {
    let (slug, shared) = installed_receipt(id, provider, store)
        .ok_or_else(|| BridgeError::Invalid("Bridge's record of this install disappeared after the preview.".into()))?;
    let backup = rollback_copy(store, provider, &slug);
    let Some(previous) = shared.previous.filter(|_| backup.is_dir()) else {
        let removed = uninstall(id, provider, home, store)?;
        return Ok(format!("{removed}. There was no earlier version to put back."));
    };
    let root = provider.skill_root(home);
    let destination = root.join(&slug);
    let there = fs::symlink_metadata(&destination).ok();
    if there.as_ref().is_some_and(|metadata| !metadata.file_type().is_dir()) {
        return Err(BridgeError::Invalid(format!("{} is not a folder Bridge made, so it was left alone.", destination.display())));
    }
    fs::create_dir_all(&root)?;
    let staging = temporary(&root, &slug, "new");
    if let Err(error) = copy_tree(&backup, &staging, 0) {
        tidy(&staging);
        return Err(error);
    }
    // What is installed now becomes the copy a later rollback puts back.
    let current = if there.is_some() {
        match copy_beside(&destination, &backup) {
            Ok(current) => Some(current),
            Err(error) => {
                tidy(&staging);
                return Err(error);
            }
        }
    } else {
        None
    };
    let swapped = current.as_ref().map(|_| PreviousCopy { rev: shared.rev, version: shared.version });
    let receipt = SkillReceipt {
        skill_id: id.to_owned(),
        source: format!("shared:{}", shared.owner_id),
        current_ref: format!("rev-{}", previous.rev),
        previous_ref: swapped.map(|copy| format!("rev-{}", copy.rev)),
        installed_at: Utc::now().to_rfc3339(),
        shared: Some(SharedReceipt { rev: previous.rev, version: previous.version, previous: swapped, ..shared.clone() }),
    };
    let staged = [Some(staging.as_path()), current.as_deref()].into_iter().flatten().collect::<Vec<_>>();
    let mut leftovers = Vec::new();
    commit(&staged, |moves| {
        leftovers.extend(moves.set_aside(&destination, temporary(&root, &slug, "old"))?);
        moves.rename(&staging, &destination)?;
        leftovers.extend(moves.set_aside(&backup, beside(&backup, "old")?)?);
        if let Some(current) = &current {
            moves.rename(current, &backup)?;
        }
        write_receipt(store, provider, &slug, &receipt)
    })?;
    for path in &leftovers {
        tidy(path);
    }
    Ok(format!("Rolled {} back to version {} for {}", shared.name, previous.version, harness_label(provider)))
}

/// Remove Bridge's copy, its rollback copy and its receipt. Something other
/// than a folder where the copy was (a symlink, a file) is not Bridge's, so it
/// stays; only Bridge's record of the install goes.
fn uninstall(id: &str, provider: SkillProvider, home: &Path, store: &Path) -> Result<String, BridgeError> {
    let (slug, shared) = installed_receipt(id, provider, store)
        .ok_or_else(|| BridgeError::Invalid("Bridge will not remove a skill it did not install.".into()))?;
    let folder = provider.skill_root(home).join(&slug);
    let foreign = fs::symlink_metadata(&folder).is_ok_and(|metadata| !metadata.file_type().is_dir());
    if !foreign {
        remove_any(&folder)?;
    }
    remove_any(&rollback_copy(store, provider, &slug))?;
    remove_any(&receipt_path(store, provider, &slug))?;
    Ok(if foreign {
        format!(
            "Forgot {} for {}. {} is not a folder Bridge made, so it was left alone",
            shared.name,
            harness_label(provider),
            folder.display()
        )
    } else {
        format!("Removed {} from {}", shared.name, harness_label(provider))
    })
}

// --- publishing a Personal skill ------------------------------------------------

/// The folder of the Personal skill `skill_id` (`personal:<name>`) and the
/// harnesses it is installed for. Harnesses are searched in the Personal
/// list's order, so the folder shared is the one whose description it shows.
fn personal_folder(skill_id: &str, home: &Path, store: &Path) -> Option<(PathBuf, Vec<SkillProvider>)> {
    let name = skill_id.strip_prefix("personal:")?;
    let managed = super::managed_folders(home, store);
    let mut folder = None;
    let mut providers = Vec::new();
    for provider in ALL_PROVIDERS {
        for (found, path) in provider.discovery_roots(home).into_iter().flat_map(|root| collect_skill_files(&root)) {
            if found != name {
                continue;
            }
            let slug = found.split(':').next_back().unwrap_or(&found);
            if !matches!(read_receipt(store, provider, slug), ReceiptRead::Missing)
                || path.parent().is_some_and(|parent| managed.contains(parent))
            {
                continue;
            }
            if !providers.contains(&provider) {
                providers.push(provider);
            }
            if folder.is_none() {
                folder = path.parent().map(Path::to_path_buf);
            }
        }
    }
    Some((folder?, providers))
}

/// A folder name as a slug: lowercase, every other character a dash.
pub(crate) fn slug_of(folder: &str) -> Option<String> {
    let mut slug = String::new();
    for character in folder.chars() {
        let next = if character.is_ascii_alphanumeric() { character.to_ascii_lowercase() } else { '-' };
        if next == '-' && (slug.is_empty() || slug.ends_with('-')) {
            continue;
        }
        slug.push(next);
    }
    let slug = slug.trim_end_matches('-').chars().take(64).collect::<String>();
    let slug = slug.trim_end_matches('-').to_owned();
    valid_slug(&slug).then_some(slug)
}

fn frontmatter_name(skill_md: &str) -> Option<String> {
    let frontmatter = skill_md.strip_prefix("---")?.split_once("---")?.0;
    frontmatter.lines().find_map(|line| {
        let value = line.trim().strip_prefix("name:")?.trim().trim_matches(['\'', '"']);
        (!value.is_empty()).then(|| value.to_owned())
    })
}

/// `text` without control characters, at most `max` UTF-16 units: Bridge
/// Cloud counts a name's length as JavaScript does.
fn one_line(text: &str, max: usize) -> String {
    clip_utf16(text.chars().filter(|character| !character.is_control()), max).trim().to_owned()
}

fn clip_utf16(characters: impl Iterator<Item = char>, max: usize) -> String {
    let mut units = 0;
    characters
        .take_while(|character| {
            units += character.len_utf16();
            units <= max
        })
        .collect()
}

fn left_out(list: &mut Vec<wire::SharedSkillLeftOut>, path: String, reason: &str) {
    if list.len() < MAX_LEFT_OUT {
        list.push(wire::SharedSkillLeftOut { path, reason: reason.into() });
    }
}

const TOO_LARGE: &str = "This skill is larger than 512 KB. A shared skill holds at most 512 KB of text.";

fn too_many_files() -> BridgeError {
    BridgeError::Invalid(format!("This skill has more than {MAX_FILES} files. A shared skill holds at most {MAX_FILES}."))
}

/// Whether the first bytes of a file read as text: UTF-8, no NUL. A
/// character cut off at the end of the read does not count against it.
fn starts_as_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0)
        && match std::str::from_utf8(bytes) {
            Ok(_) => true,
            Err(error) => error.error_len().is_none(),
        }
}

/// Read a Personal skill's folder as it would be shared. Hidden files,
/// symlinks, files that are not text and paths the cloud would refuse are
/// left out and listed; over 64 files or 512 KB refuses the whole skill.
pub(crate) fn bundle(skill_id: &str, home: &Path, store: &Path) -> Result<Bundle, BridgeError> {
    let (folder, harnesses) = personal_folder(skill_id, home, store)
        .ok_or_else(|| BridgeError::Invalid("That Personal skill is no longer on this Mac.".into()))?;
    let folder_name = folder.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let slug = slug_of(&folder_name).ok_or_else(|| {
        BridgeError::Invalid("Rename this skill's folder to use letters and digits before sharing it.".into())
    })?;
    let mut walked = Walk::default();
    walk(&folder, "", 0, &mut walked)?;
    let Walk { mut files, mut skipped, .. } = walked;
    files.sort_by(|left: &wire::SharedSkillFile, right| left.path.cmp(&right.path));
    skipped.sort_by(|left: &wire::SharedSkillLeftOut, right| left.path.cmp(&right.path));
    let skill_md = files
        .iter()
        .find(|file| file.path == "SKILL.md")
        .ok_or_else(|| BridgeError::Invalid("This skill's SKILL.md cannot be shared.".into()))?;
    let name = frontmatter_name(&skill_md.text).map(|name| one_line(&name, MAX_NAME)).filter(|name| !name.is_empty()).unwrap_or_else(|| one_line(&folder_name, MAX_NAME));
    // From the SKILL.md that uploads, not a second read of the folder.
    let description = clip_utf16(description_of(&skill_md.text).chars().filter(|character| !character.is_control()), MAX_DESCRIPTION);
    let bundle = Bundle { name, slug, description, harnesses, files, left_out: skipped };
    check_files(&bundle.files).map_err(BridgeError::Invalid)?;
    Ok(bundle)
}

/// What reading a Personal skill's folder found so far.
#[derive(Default)]
struct Walk {
    files: Vec<wire::SharedSkillFile>,
    skipped: Vec<wire::SharedSkillLeftOut>,
    bytes: u64,
    entries: usize,
}

/// Read `folder` as it would be shared. Stops as soon as the skill is over a
/// limit, so a folder with `node_modules` in it is never read whole.
fn walk(folder: &Path, prefix: &str, depth: usize, walked: &mut Walk) -> Result<(), BridgeError> {
    // Read one entry past the limit at most, so a huge folder is never listed whole.
    let room = MAX_ENTRIES.saturating_sub(walked.entries) + 1;
    let mut entries = fs::read_dir(folder)?.flatten().take(room).collect::<Vec<_>>();
    walked.entries += entries.len();
    if walked.entries > MAX_ENTRIES {
        return Err(too_many_files());
    }
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let kind = entry.file_type()?;
        if name.starts_with('.') {
            left_out(&mut walked.skipped, path, "hidden");
        } else if kind.is_symlink() {
            left_out(&mut walked.skipped, path, "symlink");
        } else if !valid_segment(&name) || path.len() > MAX_PATH || depth + 1 > MAX_SEGMENTS {
            left_out(&mut walked.skipped, path, "unsupported_path");
        } else if kind.is_dir() {
            walk(&entry.path(), &path, depth + 1, walked)?;
        } else if kind.is_file() {
            let size = entry.metadata()?.len();
            if walked.bytes.saturating_add(size) > MAX_BYTES {
                // Too big to fit: only a text file makes the skill too large;
                // a large image or PDF is left out like any other binary.
                let mut head = Vec::with_capacity(PEEK_BYTES);
                std::io::Read::read_to_end(&mut std::io::Read::take(fs::File::open(entry.path())?, PEEK_BYTES as u64), &mut head)?;
                if starts_as_text(&head) {
                    return Err(BridgeError::Invalid(TOO_LARGE.into()));
                }
                left_out(&mut walked.skipped, path, "not_text");
                continue;
            }
            match String::from_utf8(fs::read(entry.path())?) {
                Ok(text) if !text.contains('\0') => {
                    if walked.files.len() == MAX_FILES {
                        return Err(too_many_files());
                    }
                    walked.bytes += text.len() as u64;
                    walked.files.push(wire::SharedSkillFile { path, text });
                }
                _ => left_out(&mut walked.skipped, path, "not_text"),
            }
        }
    }
    Ok(())
}

/// Preview sharing `bundle` with `owner_id`. `existing` is that owner's live
/// skill with the same slug, if any: the person's own is updated, anyone
/// else's refuses.
pub(crate) fn publish_preview(
    skill_id: &str,
    bundle: Bundle,
    owner_id: &str,
    existing: Option<&CloudSkill>,
    me: &str,
    consents: &Mutex<HashMap<String, SkillConsent>>,
) -> Result<wire::SharedSkillPublishPreview, BridgeError> {
    if let Some(existing) = existing.filter(|existing| existing.author_person_id != me) {
        let who = existing.author_name.clone().unwrap_or_else(|| "A teammate".into());
        return Err(BridgeError::Invalid(format!(
            "{who} already shared a skill named {} here. Rename your skill's folder to share yours.",
            bundle.slug
        )));
    }
    let harnesses = if bundle.harnesses.is_empty() { vec![SkillProvider::Claude] } else { bundle.harnesses.clone() };
    let body = json!({
        "name": bundle.name,
        "slug": bundle.slug,
        "description": bundle.description,
        "harnesses": harnesses.iter().map(|provider| harness_key(*provider)).collect::<Vec<_>>(),
        "files": bundle.files,
    });
    // Bridge Cloud's 512 KB is the stored payload as JSON: the body with its
    // escapes, plus the author and the version it adds.
    let mut stored = body.clone();
    stored["author_person_id"] = json!(me);
    stored["version"] = json!(existing.map_or(1, |existing| existing.version.saturating_add(1)));
    if serde_json::to_vec(&stored).map_or(u64::MAX, |bytes| bytes.len() as u64) > MAX_BYTES {
        return Err(BridgeError::Invalid(
            "This skill is larger than 512 KB once packed for Bridge Cloud. Remove a file and share it again.".into(),
        ));
    }
    let expires_at = Utc::now().timestamp() + CONSENT_TTL_SECONDS;
    let confirmation_id = remember_consent(
        consents,
        SkillConsent {
            skill_id: skill_id.to_owned(),
            action: SkillAction::Install,
            targets: harnesses.clone(),
            pinned_ref: String::new(),
            expires_at,
            plan: Some(Box::new(Plan::Publish(PublishPlan {
                person_id: me.to_owned(),
                owner_id: owner_id.to_owned(),
                body,
                update: existing.map(|existing| (existing.id.clone(), existing.rev)),
            }))),
        },
    );
    Ok(wire::SharedSkillPublishPreview {
        confirmation_id,
        expires_at: super::expiry_text(expires_at),
        owner_id: owner_id.to_owned(),
        bytes: bundle.bytes(),
        name: bundle.name,
        slug: bundle.slug,
        description: bundle.description,
        harnesses: harnesses.into_iter().map(wire_provider).collect(),
        files: bundle.files.iter().map(|file| wire::SharedSkillFileSize { path: file.path.clone(), bytes: file.text.len() as u64 }).collect(),
        left_out: bundle.left_out,
        replaces_version: existing.map(|existing| existing.version),
    })
}

/// The publish a confirmation stands for, once.
pub(crate) fn take_publish(consents: &Mutex<HashMap<String, SkillConsent>>, confirmation_id: &str) -> Result<PublishPlan, BridgeError> {
    match take_consent(consents, confirmation_id)?.plan.map(|plan| *plan) {
        Some(Plan::Publish(plan)) => Ok(plan),
        _ => Err(BridgeError::Invalid("That confirmation is not for sharing a skill.".into())),
    }
}

#[cfg(test)]
#[path = "shared_tests.rs"]
mod tests;
