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
    collect_skill_files, read_description, read_receipt, receipt_path, remember_consent,
    take_consent, validate_targets, write_receipt, CommunitySkill, ReceiptRead, SkillAction,
    SkillActionResult, SkillConsent, SkillPreview, SkillProvider, SkillProviderState,
    SkillReceipt, CONSENT_TTL_SECONDS,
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

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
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
            let on_disk = fs::symlink_metadata(provider.skill_root(home).join(&skill.slug).join("SKILL.md"))
                .is_ok_and(|metadata| metadata.file_type().is_file());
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

/// A cloud skill as the Skills page lists it.
pub(crate) fn view(skill: &CloudSkill, me: &str, home: &Path, store: &Path) -> wire::SharedSkill {
    let providers = skill.providers();
    wire::SharedSkill {
        id: shared_id(&skill.owner_id, &skill.id),
        record_id: skill.id.clone(),
        owner_id: skill.owner_id.clone(),
        name: skill.name.clone(),
        slug: skill.slug.clone(),
        description: skill.description.clone(),
        harnesses: providers.iter().copied().map(wire_provider).collect(),
        author_person_id: skill.author_person_id.clone(),
        author_name: skill.author_name.clone(),
        mine: skill.author_person_id == me,
        version: skill.version,
        rev: skill.rev,
        updated_at: skill.updated_at.clone(),
        file_count: skill.file_count,
        bytes: skill.bytes,
        installs: providers.into_iter().map(|provider| install_state(skill, provider, home, store)).collect(),
    }
}

fn looks_like_a_script(file: &wire::SharedSkillFile) -> bool {
    let extension = file.path.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase());
    matches!(extension.as_deref(), Some("sh" | "bash" | "zsh" | "py" | "js" | "mjs" | "cjs" | "ts" | "rb" | "pl" | "ps1"))
        || file.text.starts_with("#!")
}

/// The preview's skill card for a shared skill, in the community card's shape.
fn card(skill: &CloudSkill, home: &Path, store: &Path) -> CommunitySkill {
    let providers = skill.providers();
    let scripts = skill.files.iter().any(looks_like_a_script);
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
        permissions: vec![if scripts { "Includes scripts an agent may run".into() } else { "Instructions only".into() }],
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
        changes.push(match (action, shared.previous) {
            (SkillAction::Rollback, Some(previous)) => format!(
                "Put back {}'s version {} of {} in place of version {}",
                harness_label(*target),
                previous.version,
                shared.name,
                shared.version
            ),
            (SkillAction::Rollback, None) => format!(
                "Remove {}'s first install of {}: there is no earlier version",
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

/// Remove whatever is at `path`, without following a symlink.
/// Remove a temporary or rollback folder on a path where the change already
/// failed or finished. A leftover is a hidden folder and harmless, so a
/// failure is only logged.
fn tidy(path: &Path) {
    if let Err(error) = remove_any(path) {
        eprintln!("bridge: could not remove {}: {error}", path.display());
    }
}

fn remove_any(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// Move `from` to `to`, copying when they are on different volumes.
fn move_tree(from: &Path, to: &Path) -> Result<(), BridgeError> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    remove_any(to)?;
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_tree(from, to, 0)?;
    remove_any(from)?;
    Ok(())
}

fn temporary(root: &Path, slug: &str, kind: &str) -> PathBuf {
    root.join(format!(".{slug}.bridge-{kind}-{}", Uuid::new_v4().simple()))
}

/// Put the folder `staging` at `destination`, moving what was there to
/// `aside`. Puts it back when the move fails.
fn swap_in(staging: &Path, destination: &Path, aside: Option<&Path>) -> Result<(), BridgeError> {
    if let Some(aside) = aside {
        fs::rename(destination, aside)?;
        if let Err(error) = fs::rename(staging, destination) {
            if let Err(restore) = fs::rename(aside, destination) {
                eprintln!("bridge: could not put {} back: {restore}", destination.display());
            }
            return Err(error.into());
        }
        return Ok(());
    }
    fs::rename(staging, destination)?;
    Ok(())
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
    fs::create_dir_all(&root)?;
    let staging = temporary(&root, &skill.slug, "new");
    if let Err(error) = write_tree(&staging, &skill.files) {
        tidy(&staging);
        return Err(error);
    }
    let aside = there.is_some().then(|| temporary(&root, &skill.slug, "old"));
    if let Err(error) = swap_in(&staging, &destination, aside.as_deref()) {
        tidy(&staging);
        return Err(error);
    }
    let rollback = rollback_copy(store, provider, &skill.slug);
    let previous = match (&earlier, &aside) {
        // An update keeps what it replaced for rollback.
        (Some(shared), Some(aside)) if shared.rev != skill.rev => {
            move_tree(aside, &rollback)?;
            Some(PreviousCopy { rev: shared.rev, version: shared.version })
        }
        // The same revision again: the earlier rollback copy still stands.
        (Some(shared), aside) => {
            if let Some(aside) = aside {
                tidy(aside);
            }
            shared.previous
        }
        (None, _) => {
            tidy(&rollback);
            None
        }
    };
    write_receipt(
        store,
        provider,
        &skill.slug,
        &SkillReceipt {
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
        },
    )?;
    Ok(match earlier {
        Some(shared) if shared.rev != skill.rev => {
            format!("Updated {} for {} to version {}", skill.name, harness_label(provider), skill.version)
        }
        _ => format!("Installed {} for {}", skill.name, harness_label(provider)),
    })
}

fn rollback(id: &str, provider: SkillProvider, home: &Path, store: &Path) -> Result<String, BridgeError> {
    let (slug, shared) = installed_receipt(id, provider, store)
        .ok_or_else(|| BridgeError::Invalid("Bridge's record of this install disappeared after the preview.".into()))?;
    let backup = rollback_copy(store, provider, &slug);
    let Some(previous) = shared.previous.filter(|_| backup.is_dir()) else {
        uninstall(id, provider, home, store)?;
        return Ok(format!("Removed the first install of {} from {}", shared.name, harness_label(provider)));
    };
    let root = provider.skill_root(home);
    let destination = root.join(&slug);
    let staging = temporary(&root, &slug, "new");
    if let Err(error) = copy_tree(&backup, &staging, 0) {
        tidy(&staging);
        return Err(error);
    }
    let there = fs::symlink_metadata(&destination).is_ok_and(|metadata| metadata.file_type().is_dir());
    let aside = there.then(|| temporary(&root, &slug, "old"));
    if let Err(error) = swap_in(&staging, &destination, aside.as_deref()) {
        tidy(&staging);
        return Err(error);
    }
    match &aside {
        Some(aside) => move_tree(aside, &backup)?,
        None => remove_any(&backup)?,
    }
    let swapped = aside.map(|_| PreviousCopy { rev: shared.rev, version: shared.version });
    write_receipt(
        store,
        provider,
        &slug,
        &SkillReceipt {
            skill_id: id.to_owned(),
            source: format!("shared:{}", shared.owner_id),
            current_ref: format!("rev-{}", previous.rev),
            previous_ref: swapped.map(|copy| format!("rev-{}", copy.rev)),
            installed_at: Utc::now().to_rfc3339(),
            shared: Some(SharedReceipt { rev: previous.rev, version: previous.version, previous: swapped, ..shared.clone() }),
        },
    )?;
    Ok(format!("Rolled {} back to version {} for {}", shared.name, previous.version, harness_label(provider)))
}

fn uninstall(id: &str, provider: SkillProvider, home: &Path, store: &Path) -> Result<String, BridgeError> {
    let (slug, shared) = installed_receipt(id, provider, store)
        .ok_or_else(|| BridgeError::Invalid("Bridge will not remove a skill it did not install.".into()))?;
    remove_any(&provider.skill_root(home).join(&slug))?;
    remove_any(&rollback_copy(store, provider, &slug))?;
    remove_any(&receipt_path(store, provider, &slug))?;
    Ok(format!("Removed {} from {}", shared.name, harness_label(provider)))
}

// --- publishing a Personal skill ------------------------------------------------

/// The folder of the Personal skill `skill_id` (`personal:<name>`) and the
/// harnesses it is installed for.
fn personal_folder(skill_id: &str, home: &Path, store: &Path) -> Option<(PathBuf, Vec<SkillProvider>)> {
    let name = skill_id.strip_prefix("personal:")?;
    let managed = super::managed_folders(home, store);
    let mut folder = None;
    let mut providers = Vec::new();
    for provider in [SkillProvider::Claude, SkillProvider::Codex, SkillProvider::OpenCode] {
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

fn one_line(text: &str, max: usize) -> String {
    text.chars().filter(|character| !character.is_control()).take(max).collect::<String>().trim().to_owned()
}

fn left_out(list: &mut Vec<wire::SharedSkillLeftOut>, path: String, reason: &str) {
    list.push(wire::SharedSkillLeftOut { path, reason: reason.into() });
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
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let mut bytes = 0u64;
    walk(&folder, "", 0, &mut files, &mut skipped, &mut bytes)?;
    files.sort_by(|left: &wire::SharedSkillFile, right| left.path.cmp(&right.path));
    skipped.sort_by(|left: &wire::SharedSkillLeftOut, right| left.path.cmp(&right.path));
    if files.len() > MAX_FILES {
        return Err(BridgeError::Invalid(format!("This skill has {} files. A shared skill holds at most {MAX_FILES}.", files.len())));
    }
    let skill_md = files
        .iter()
        .find(|file| file.path == "SKILL.md")
        .ok_or_else(|| BridgeError::Invalid("This skill's SKILL.md cannot be shared.".into()))?;
    let name = frontmatter_name(&skill_md.text).map(|name| one_line(&name, MAX_NAME)).filter(|name| !name.is_empty()).unwrap_or_else(|| one_line(&folder_name, MAX_NAME));
    let description = read_description(&folder.join("SKILL.md")).chars().filter(|character| !character.is_control()).take(MAX_DESCRIPTION).collect();
    let bundle = Bundle { name, slug, description, harnesses, files, left_out: skipped };
    check_files(&bundle.files).map_err(BridgeError::Invalid)?;
    Ok(bundle)
}

fn walk(
    folder: &Path,
    prefix: &str,
    depth: usize,
    files: &mut Vec<wire::SharedSkillFile>,
    skipped: &mut Vec<wire::SharedSkillLeftOut>,
    bytes: &mut u64,
) -> Result<(), BridgeError> {
    let mut entries = fs::read_dir(folder)?.flatten().collect::<Vec<_>>();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let kind = entry.file_type()?;
        if name.starts_with('.') {
            left_out(skipped, path, "hidden");
        } else if kind.is_symlink() {
            left_out(skipped, path, "symlink");
        } else if !valid_segment(&name) || path.len() > MAX_PATH || depth + 1 > MAX_SEGMENTS {
            left_out(skipped, path, "unsupported_path");
        } else if kind.is_dir() {
            walk(&entry.path(), &path, depth + 1, files, skipped, bytes)?;
        } else if kind.is_file() {
            let size = entry.metadata()?.len();
            if *bytes + size > MAX_BYTES {
                return Err(BridgeError::Invalid("This skill is larger than 512 KB. A shared skill holds at most 512 KB of text.".into()));
            }
            match String::from_utf8(fs::read(entry.path())?) {
                Ok(text) if !text.contains('\0') => {
                    *bytes += text.len() as u64;
                    files.push(wire::SharedSkillFile { path, text });
                }
                _ => left_out(skipped, path, "not_text"),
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
