//! Installing an ACP Registry agent onto this machine, and the receipt that
//! says what was installed.
//!
//! **Bridge installs from the source the registry names and nowhere else.** A
//! binary comes from its entry's HTTPS archive, an `npx` package from the npm
//! registry through the user's own `npm`, a `uvx` package from PyPI through the
//! user's own `uv`. Nothing is mirrored, re-hosted, or modified: what runs is
//! the vendor's artifact, unmodified, which is also what vendor terms such as
//! Antigravity's ask of a third-party harness.
//!
//! **The receipt is the source of truth.** An agent is installed when
//! `<data>/acp-agents/<id>/receipt.json` names an executable inside its own
//! directory, and not otherwise. The receipt is written last and atomically, so
//! an install that fails at any step leaves the previous receipt, and the
//! version it names, exactly as they were.
//!
//! **An archive is untrusted input.** Entries that would land outside the
//! install root are refused rather than skipped, the declared command must
//! resolve inside the root after symlinks are followed, a download is bounded
//! in size, and a published SHA-256 is checked before anything is extracted.

use crate::{
    acp_registry::{self, PlatformTarget, RegistryAgent},
    BridgeError,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    ffi::OsString,
    fs,
    io::{Read, Seek, Write},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};

/// The largest archive Bridge will download. The biggest live build is a few
/// hundred MiB; this bounds a broken or hostile URL, not a legitimate agent.
pub const MAX_ARCHIVE_BYTES: u64 = 1024 * 1024 * 1024;

/// The most an archive may expand to on disk, and the most entries it may
/// hold. The download cap bounds compressed bytes only; these bound what a
/// small compressed bomb could unpack into.
pub const MAX_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
pub const MAX_ARCHIVE_ENTRIES: usize = 200_000;

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_RECEIPT_BYTES: u64 = 256 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_SYMLINK_HOPS: usize = 40;
const RECEIPT_SCHEMA: u32 = 1;

/// Agent directories with an install, update, or removal in flight. One
/// operation per agent at a time; a second is refused rather than queued
/// behind the first.
static BUSY: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// How an agent was installed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DistributionKind {
    Binary,
    Npx,
    Uvx,
}

impl DistributionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Binary => "binary",
            Self::Npx => "npx",
            Self::Uvx => "uvx",
        }
    }
}

/// What Bridge installed for one agent, and how to launch it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentReceipt {
    pub schema: u32,
    pub agent_id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub distribution: DistributionKind,
    /// The directory this version lives in.
    pub install_dir: PathBuf,
    pub executable: PathBuf,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Directories prepended to the agent's `PATH`: where the package
    /// manager's runtime (`node`, `python`) was found at install time.
    #[serde(default)]
    pub path_prepend: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub platform: String,
    pub installed_at: String,
    /// When the registry snapshot this install came from was fetched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_fetched_at: Option<String>,
}

/// Where every registry agent lives under a data directory.
pub fn agents_root(data_dir: &Path) -> PathBuf {
    data_dir.join("acp-agents")
}

fn agent_dir(data_dir: &Path, id: &str) -> Result<PathBuf, BridgeError> {
    if !acp_registry::is_safe_agent_id(id) {
        return Err(BridgeError::Invalid(format!("{id:?} is not a valid agent id")));
    }
    Ok(agents_root(data_dir).join(id))
}

fn receipt_path(data_dir: &Path, id: &str) -> Result<PathBuf, BridgeError> {
    Ok(agent_dir(data_dir, id)?.join("receipt.json"))
}

/// The install method Bridge uses for an agent on this host: a binary build
/// first, then `npx`, then `uvx` (the same order T3 Code uses). `None` when the
/// agent offers nothing this host can run.
pub fn choose_distribution(agent: &RegistryAgent) -> Option<DistributionKind> {
    choose_distribution_for(agent, PlatformTarget::current())
}

fn choose_distribution_for(
    agent: &RegistryAgent,
    platform: Option<PlatformTarget>,
) -> Option<DistributionKind> {
    if platform.is_some_and(|target| agent.distribution.binary.contains_key(&target)) {
        Some(DistributionKind::Binary)
    } else if agent.distribution.npx.is_some() {
        Some(DistributionKind::Npx)
    } else if agent.distribution.uvx.is_some() {
        Some(DistributionKind::Uvx)
    } else {
        None
    }
}

/// Read one agent's receipt. `None` for a missing, oversized, corrupt, or
/// foreign receipt, and for one whose version directory or executable is gone
/// or lies outside the agent's own directory: a receipt that does not describe
/// a runnable install is not an install.
pub fn read_receipt(data_dir: &Path, id: &str) -> Option<AgentReceipt> {
    let path = receipt_path(data_dir, id).ok()?;
    let mut raw = Vec::new();
    fs::File::open(&path)
        .ok()?
        .take(MAX_RECEIPT_BYTES + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() as u64 > MAX_RECEIPT_BYTES {
        return None;
    }
    let receipt: AgentReceipt = serde_json::from_slice(&raw).ok()?;
    let root = agent_dir(data_dir, id).ok()?.canonicalize().ok()?;
    let install_dir = receipt.install_dir.canonicalize().ok()?;
    let executable = receipt.executable.canonicalize().ok()?;
    (receipt.schema == RECEIPT_SCHEMA
        && receipt.agent_id == id
        && acp_registry::builtin_alias(id).is_none()
        && install_dir != root
        && install_dir.starts_with(&root)
        && install_dir.is_dir()
        && executable.starts_with(&install_dir)
        && executable.is_file())
    .then_some(receipt)
}

/// Every installed registry agent, by id. Unreadable entries are skipped.
pub fn read_receipts(data_dir: &Path) -> Vec<AgentReceipt> {
    let Ok(entries) = fs::read_dir(agents_root(data_dir)) else {
        return Vec::new();
    };
    let mut receipts: Vec<AgentReceipt> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter_map(|id| read_receipt(data_dir, &id))
        .collect();
    receipts.sort_by(|left, right| left.agent_id.cmp(&right.agent_id));
    receipts
}

fn write_receipt(data_dir: &Path, receipt: &AgentReceipt) -> Result<(), BridgeError> {
    let path = receipt_path(data_dir, &receipt.agent_id)?;
    let parent = path
        .parent()
        .ok_or_else(|| BridgeError::Invalid("receipt path has no parent".into()))?;
    fs::create_dir_all(parent)?;
    let encoded = serde_json::to_vec_pretty(receipt)
        .map_err(|error| BridgeError::Invalid(format!("cannot encode receipt: {error}")))?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(&encoded)?;
    temp.as_file().sync_all()?;
    temp.persist(&path).map_err(|error| BridgeError::Io(error.error))?;
    Ok(())
}

struct BusyGuard(String);

impl BusyGuard {
    fn claim(root: &Path, id: &str) -> Result<Self, BridgeError> {
        let key = root.to_string_lossy().into_owned();
        let mut busy = BUSY.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !busy.insert(key.clone()) {
            return Err(BridgeError::Invalid(format!(
                "{id} is already being installed or removed"
            )));
        }
        Ok(Self(key))
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        BUSY.lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.0);
    }
}

/// Fetches an archive. A trait so tests can install without a network.
pub trait ArchiveSource {
    /// Write the body at `url` into `sink`, refusing more than `limit` bytes.
    fn fetch(&self, url: &str, sink: &mut dyn Write, limit: u64) -> Result<u64, BridgeError>;
}

/// The real source: HTTPS only, redirects followed only to HTTPS.
pub struct HttpsArchives;

impl ArchiveSource for HttpsArchives {
    fn fetch(&self, url: &str, sink: &mut dyn Write, limit: u64) -> Result<u64, BridgeError> {
        if !url.starts_with("https://") {
            return Err(BridgeError::Invalid(format!("refusing a non-HTTPS archive URL: {url}")));
        }
        let client = reqwest::blocking::Client::builder()
            .timeout(DOWNLOAD_TIMEOUT)
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 10 {
                    attempt.error("too many redirects")
                } else if attempt.url().scheme() != "https" {
                    attempt.error("redirected away from HTTPS")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .map_err(|error| BridgeError::Invalid(error.to_string()))?;
        let response = client
            .get(url)
            .send()
            .map_err(|error| BridgeError::Invalid(format!("could not download {url}: {error}")))?;
        if !response.status().is_success() {
            return Err(BridgeError::Invalid(format!(
                "downloading {url} returned {}",
                response.status()
            )));
        }
        if response.content_length().is_some_and(|length| length > limit) {
            return Err(BridgeError::Invalid(format!(
                "the archive at {url} is larger than the {limit} byte limit"
            )));
        }
        let mut body = response.take(limit + 1);
        let copied = std::io::copy(&mut body, sink)?;
        if copied > limit {
            return Err(BridgeError::Invalid(format!(
                "the archive at {url} is larger than the {limit} byte limit"
            )));
        }
        Ok(copied)
    }
}

/// Finds a package manager. A trait so tests can pretend one is missing.
pub trait Toolchain {
    fn resolve(&self, name: &str) -> Option<PathBuf>;
    fn run(&self, command: &mut Command) -> Result<(), BridgeError>;
}

/// The user's own toolchain, found the way every Bridge adapter finds a CLI.
pub struct SystemToolchain;

impl Toolchain for SystemToolchain {
    fn resolve(&self, name: &str) -> Option<PathBuf> {
        crate::binary::resolve(name)
    }

    fn run(&self, command: &mut Command) -> Result<(), BridgeError> {
        crate::binary::hydrate_command_path(command);
        let output = command
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|error| BridgeError::Invalid(format!("could not run the installer: {error}")))?;
        if output.status.success() {
            return Ok(());
        }
        // npm and uv both print the actionable line last.
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let text = if stderr.trim().is_empty() { stdout } else { stderr };
        let tail: String = text
            .trim()
            .chars()
            .rev()
            .take(1_000)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        Err(BridgeError::Invalid(format!(
            "the installer exited with {}: {tail}",
            output.status
        )))
    }
}

/// Install `agent` from the registry onto this machine.
pub fn install(
    data_dir: &Path,
    agent: &RegistryAgent,
    registry_fetched_at: Option<&str>,
) -> Result<AgentReceipt, BridgeError> {
    install_with(
        data_dir,
        agent,
        registry_fetched_at,
        &HttpsArchives,
        &SystemToolchain,
        PlatformTarget::current(),
    )
}

pub fn install_with(
    data_dir: &Path,
    agent: &RegistryAgent,
    registry_fetched_at: Option<&str>,
    archives: &dyn ArchiveSource,
    toolchain: &dyn Toolchain,
    platform: Option<PlatformTarget>,
) -> Result<AgentReceipt, BridgeError> {
    if let Some(harness) = acp_registry::builtin_alias(&agent.id) {
        return Err(BridgeError::Invalid(format!(
            "{} is built into Bridge as the {harness} agent; use it from Coding agents",
            agent.name
        )));
    }
    let root = agent_dir(data_dir, &agent.id)?;
    let _busy = BusyGuard::claim(&root, &agent.id)?;
    let kind = choose_distribution_for(agent, platform).ok_or_else(|| {
        BridgeError::Invalid(format!(
            "{} has no build for this operating system and architecture",
            agent.name
        ))
    })?;
    fs::create_dir_all(&root)?;
    let previous = read_receipt(data_dir, &agent.id);
    // Every attempt gets a directory of its own. Nothing a running session
    // uses is touched until the new receipt names the new directory, a failed
    // attempt only ever removes its own directory, and a uv environment
    // (whose scripts bake in their absolute path) never has to be moved.
    let version_dir = root.join(format!(
        "{}-{}-{}",
        path_safe(&agent.version),
        kind.as_str(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    let mut receipt = AgentReceipt {
        schema: RECEIPT_SCHEMA,
        agent_id: agent.id.clone(),
        name: agent.name.clone(),
        version: agent.version.clone(),
        description: agent.description.clone(),
        distribution: kind,
        install_dir: version_dir.clone(),
        executable: PathBuf::new(),
        args: Vec::new(),
        env: BTreeMap::new(),
        path_prepend: Vec::new(),
        archive: None,
        sha256: None,
        package: None,
        platform: platform.map(|target| target.as_key().to_owned()).unwrap_or_default(),
        installed_at: chrono::Utc::now().to_rfc3339(),
        registry_fetched_at: registry_fetched_at.map(str::to_owned),
    };
    let result = match kind {
        DistributionKind::Binary => install_binary(agent, platform, &root, &version_dir, archives, &mut receipt),
        DistributionKind::Npx => install_npm(agent, &version_dir, toolchain, &mut receipt),
        DistributionKind::Uvx => install_uv(agent, &version_dir, toolchain, &mut receipt),
    }
    .and_then(|()| write_receipt(data_dir, &receipt));
    if let Err(error) = result {
        drop(fs::remove_dir_all(&version_dir));
        return Err(error);
    }
    prune_versions(&root, &receipt, previous.as_ref());
    Ok(receipt)
}

/// Remove an agent: its receipt and every installed version. Sessions that
/// used it keep their history; they simply have no harness to resume on.
pub fn uninstall(data_dir: &Path, id: &str) -> Result<(), BridgeError> {
    let root = agent_dir(data_dir, id)?;
    let _busy = BusyGuard::claim(&root, id)?;
    if !root.exists() {
        return Err(BridgeError::Invalid(format!("{id} is not installed")));
    }
    // Receipt first: once it is gone the agent is not installed, even if a
    // file below it is held open and the tree cannot be removed completely.
    drop(fs::remove_file(root.join("receipt.json")));
    fs::remove_dir_all(&root)?;
    Ok(())
}

fn path_safe(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | '+') {
                character
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

/// Keep the version just installed and the one it replaced (a running session
/// may still be using it), and remove everything else under the agent's
/// directory: older versions, and leftovers of an attempt that never finished.
fn prune_versions(root: &Path, current: &AgentReceipt, previous: Option<&AgentReceipt>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_dir() {
            continue;
        }
        let keep = path == current.install_dir
            || previous.is_some_and(|previous| previous.install_dir == path);
        if !keep {
            drop(fs::remove_dir_all(path));
        }
    }
}

fn install_binary(
    agent: &RegistryAgent,
    platform: Option<PlatformTarget>,
    root: &Path,
    version_dir: &Path,
    archives: &dyn ArchiveSource,
    receipt: &mut AgentReceipt,
) -> Result<(), BridgeError> {
    let build = platform
        .and_then(|target| agent.distribution.binary.get(&target))
        .ok_or_else(|| BridgeError::Invalid(format!("{} has no build for this platform", agent.name)))?;
    if !build.archive.starts_with("https://") {
        return Err(BridgeError::Invalid(format!(
            "{} publishes its build over a non-HTTPS URL; Bridge will not download it",
            agent.name
        )));
    }
    let relative = relative_command(&build.cmd)?;
    let mut download = tempfile::NamedTempFile::new_in(root)?;
    {
        let mut hashing = HashingWriter {
            inner: download.as_file_mut(),
            hasher: Sha256::new(),
        };
        archives.fetch(&build.archive, &mut hashing, MAX_ARCHIVE_BYTES)?;
        let actual = hex_lower(&hashing.hasher.finalize());
        if let Some(expected) = build.sha256.as_deref() {
            if !actual.eq_ignore_ascii_case(expected.trim()) {
                return Err(BridgeError::Invalid(format!(
                    "{} failed its integrity check: the registry publishes SHA-256 {expected} and the download is {actual}",
                    agent.name
                )));
            }
        }
        receipt.sha256 = Some(actual);
    }
    download.as_file_mut().flush()?;
    let format = ArchiveFormat::sniff(download.as_file_mut())?;
    fs::create_dir(version_dir)?;
    let file = download.as_file_mut();
    match format {
        ArchiveFormat::Gzip => extract_tar(flate2::read::GzDecoder::new(file), version_dir)?,
        ArchiveFormat::Bzip2 => extract_tar(bzip2::read::BzDecoder::new(file), version_dir)?,
        ArchiveFormat::Zip => extract_zip(file, version_dir)?,
        ArchiveFormat::Executable => {
            let mut tree = SafeTree::new(version_dir)?;
            tree.file(&relative, file, Some(0o755))?;
            tree.verify()?;
        }
    }
    let command = contained_command(version_dir, &relative, &agent.name)?;
    make_executable(&command)?;
    receipt.executable = command;
    receipt.args = build.args.clone();
    receipt.env = build.env.clone();
    receipt.archive = Some(build.archive.clone());
    Ok(())
}

struct HashingWriter<'a> {
    inner: &'a mut fs::File,
    hasher: Sha256,
}

impl Write for HashingWriter<'_> {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buffer)?;
        self.hasher.update(&buffer[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What a download actually is, read from its first bytes rather than its URL:
/// a redirecting or extensionless URL, or a format Bridge cannot unpack, must
/// not be installed as if it were the agent's executable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveFormat {
    Gzip,
    Bzip2,
    Zip,
    Executable,
}

impl ArchiveFormat {
    fn sniff(file: &mut fs::File) -> Result<Self, BridgeError> {
        let mut head = [0_u8; 8];
        file.rewind()?;
        let read = file.read(&mut head)?;
        file.rewind()?;
        Self::of_head(&head[..read])
    }

    fn of_head(head: &[u8]) -> Result<Self, BridgeError> {
        let unsupported = |name: &str| {
            Err(BridgeError::Invalid(format!(
                "the agent's build is a {name} archive, which Bridge cannot unpack yet"
            )))
        };
        match head {
            [0x1f, 0x8b, ..] => Ok(Self::Gzip),
            [b'B', b'Z', b'h', ..] => Ok(Self::Bzip2),
            [b'P', b'K', 0x03, 0x04, ..] | [b'P', b'K', 0x05, 0x06, ..] => Ok(Self::Zip),
            [0xfd, b'7', b'z', b'X', b'Z', 0x00, ..] => unsupported("xz"),
            [0x28, 0xb5, 0x2f, 0xfd, ..] => unsupported("zstd"),
            [b'7', b'z', 0xbc, 0xaf, 0x27, 0x1c, ..] => unsupported("7-Zip"),
            // ELF, Mach-O (thin and universal, either byte order), a script,
            // and a Windows PE: the formats an agent's own executable can be.
            [0x7f, b'E', b'L', b'F', ..]
            | [0xfe, 0xed, 0xfa, 0xce | 0xcf, ..]
            | [0xce | 0xcf, 0xfa, 0xed, 0xfe, ..]
            | [0xca, 0xfe, 0xba, 0xbe, ..]
            | [b'#', b'!', ..]
            | [b'M', b'Z', ..] => Ok(Self::Executable),
            _ => Err(BridgeError::Invalid(
                "the agent's build is neither an archive Bridge can unpack nor an executable".into(),
            )),
        }
    }
}

/// The registry's `cmd` (`./bin/agent`) as a relative path that cannot leave
/// the install root.
fn relative_command(cmd: &str) -> Result<PathBuf, BridgeError> {
    let mut relative = PathBuf::new();
    for component in Path::new(cmd.trim()).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => relative.push(part),
            _ => {
                return Err(BridgeError::Invalid(format!(
                    "the registry command {cmd:?} points outside its install directory"
                )))
            }
        }
    }
    if relative.as_os_str().is_empty() {
        return Err(BridgeError::Invalid(format!("the registry command {cmd:?} is empty")));
    }
    Ok(relative)
}

/// The command inside `root`, after symlinks are followed.
fn contained_command(root: &Path, relative: &Path, name: &str) -> Result<PathBuf, BridgeError> {
    let candidate = root.join(relative);
    let resolved = candidate.canonicalize().map_err(|_| {
        BridgeError::Invalid(format!(
            "{name}'s archive does not contain its command {}",
            relative.display()
        ))
    })?;
    if !resolved.starts_with(root.canonicalize()?) {
        return Err(BridgeError::Invalid(format!(
            "{name}'s command {} resolves outside its install directory",
            relative.display()
        )));
    }
    if !resolved.is_file() {
        return Err(BridgeError::Invalid(format!(
            "{name}'s command {} is not a file",
            relative.display()
        )));
    }
    Ok(candidate)
}

/// Add execute bits to the command, through the resolved file so a symlinked
/// command is checked by `contained_command` first and never chmod-ed blindly.
#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), BridgeError> {
    use std::os::unix::fs::PermissionsExt;
    let file = fs::File::open(path.canonicalize()?)?;
    let mut permissions = file.metadata()?.permissions();
    permissions.set_mode((permissions.mode() | 0o755) & 0o777);
    file.set_permissions(permissions)?;
    Ok(())
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), BridgeError> {
    Ok(())
}

fn escapes(raw: &Path) -> BridgeError {
    BridgeError::Invalid(format!(
        "refusing an archive entry that escapes the install directory: {}",
        raw.display()
    ))
}

/// A path inside an archive as a relative path, or an error naming it when it
/// is absolute or climbs out with `..`.
fn archive_entry_path(raw: &Path) -> Result<PathBuf, BridgeError> {
    let mut relative = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => relative.push(part),
            _ => return Err(escapes(raw)),
        }
    }
    Ok(relative)
}

/// A first, lexical check on a symlink target: relative, and not climbing
/// above the root from the link's own directory. It is only sound because
/// [`SafeTree`] guarantees the link's ancestors are real directories; the
/// post-extraction walk in [`SafeTree::verify`] catches what a lexical check
/// cannot (a target that climbs through another symlink).
fn check_link_target(link: &Path, target: &Path) -> Result<(), BridgeError> {
    let refused = || {
        BridgeError::Invalid(format!(
            "refusing an archive symlink that points outside the install directory: {} -> {}",
            link.display(),
            target.display()
        ))
    };
    if target.is_absolute() {
        return Err(refused());
    }
    let mut depth: i64 = i64::try_from(link.components().count()).unwrap_or(i64::MAX) - 1;
    for component in target.components() {
        match component {
            Component::ParentDir => depth -= 1,
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            _ => return Err(refused()),
        }
        if depth < 0 {
            return Err(refused());
        }
    }
    Ok(())
}

/// Writes an untrusted archive into one directory and nowhere else.
///
/// Three rules, each closing a way out of the root:
///
/// - **Never write through a symlink.** Every ancestor of an entry must be a
///   real directory (missing ones are created as real directories), and an
///   existing file or link at the entry's own path is removed before a new
///   file is created exclusively, without following links. A chain of links
///   that would carry a later entry outside the root is therefore refused at
///   the first entry that tries to pass through one.
/// - **Check every link after the fact.** Once everything is written, each
///   symlink that resolves must resolve inside the root.
/// - **Bound the expansion.** Total bytes and entry count are capped, so a
///   small compressed bomb cannot fill the disk, and only permission bits are
///   kept (never setuid, setgid or sticky).
struct SafeTree {
    root: PathBuf,
    canonical_root: PathBuf,
    bytes: u64,
    entries: usize,
    max_bytes: u64,
    max_entries: usize,
}

impl SafeTree {
    fn new(root: &Path) -> Result<Self, BridgeError> {
        Self::with_limits(root, MAX_EXTRACTED_BYTES, MAX_ARCHIVE_ENTRIES)
    }

    fn with_limits(root: &Path, max_bytes: u64, max_entries: usize) -> Result<Self, BridgeError> {
        Ok(Self {
            root: root.to_path_buf(),
            canonical_root: root.canonicalize()?,
            bytes: 0,
            entries: 0,
            max_bytes,
            max_entries,
        })
    }

    fn count(&mut self) -> Result<(), BridgeError> {
        self.entries += 1;
        if self.entries > self.max_entries {
            return Err(BridgeError::Invalid(format!(
                "the archive holds more than {} entries",
                self.max_entries
            )));
        }
        Ok(())
    }

    /// Ensure every directory between the root and `relative` is a real
    /// directory, creating missing ones, and return the destination path.
    fn destination(&self, relative: &Path) -> Result<PathBuf, BridgeError> {
        let parts: Vec<_> = relative.components().collect();
        let mut current = self.root.clone();
        for part in parts.iter().take(parts.len().saturating_sub(1)) {
            current.push(part);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => return Err(escapes(relative)),
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => {
                    return Err(BridgeError::Invalid(format!(
                        "the archive places {} beneath a file",
                        relative.display()
                    )))
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&current)?,
                Err(error) => return Err(error.into()),
            }
        }
        Ok(self.root.join(relative))
    }

    /// Remove whatever is at `destination` unless it is a directory, so a new
    /// entry replaces a file or link rather than writing through it.
    fn clear(destination: &Path, relative: &Path) -> Result<(), BridgeError> {
        match fs::symlink_metadata(destination) {
            Ok(metadata) if metadata.is_dir() => Err(BridgeError::Invalid(format!(
                "the archive replaces the directory {} with a file",
                relative.display()
            ))),
            Ok(_) => Ok(fs::remove_file(destination)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn dir(&mut self, relative: &Path) -> Result<(), BridgeError> {
        self.count()?;
        let destination = self.destination(relative)?;
        match fs::symlink_metadata(&destination) {
            Ok(metadata) if metadata.file_type().is_symlink() => Err(escapes(relative)),
            Ok(metadata) if metadata.is_dir() => Ok(()),
            Ok(_) => Err(BridgeError::Invalid(format!(
                "the archive replaces the file {} with a directory",
                relative.display()
            ))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(fs::create_dir(&destination)?),
            Err(error) => Err(error.into()),
        }
    }

    fn file(&mut self, relative: &Path, reader: &mut dyn Read, mode: Option<u32>) -> Result<(), BridgeError> {
        self.count()?;
        let destination = self.destination(relative)?;
        Self::clear(&destination, relative)?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let mut output = options.open(&destination)?;
        let remaining = self.max_bytes.saturating_sub(self.bytes);
        let copied = std::io::copy(&mut reader.take(remaining + 1), &mut output)?;
        if copied > remaining {
            return Err(BridgeError::Invalid(format!(
                "the archive expands to more than {} bytes",
                self.max_bytes
            )));
        }
        self.bytes += copied;
        #[cfg(unix)]
        if let Some(mode) = mode {
            use std::os::unix::fs::PermissionsExt;
            output.set_permissions(fs::Permissions::from_mode(mode & 0o777))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        Ok(())
    }

    fn symlink(&mut self, relative: &Path, target: &Path) -> Result<(), BridgeError> {
        self.count()?;
        check_link_target(relative, target)?;
        let destination = self.destination(relative)?;
        Self::clear(&destination, relative)?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, &destination)?;
        #[cfg(not(unix))]
        let _ = (destination, target);
        Ok(())
    }

    /// A hard link is copied from its target, which must be a regular file
    /// already written inside the root.
    fn hard_link(&mut self, relative: &Path, target: &Path) -> Result<(), BridgeError> {
        let source = self.root.join(archive_entry_path(target)?);
        let metadata = fs::symlink_metadata(&source).map_err(|_| escapes(target))?;
        if !metadata.is_file() || !source.canonicalize()?.starts_with(&self.canonical_root) {
            return Err(escapes(target));
        }
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt;
            Some(metadata.permissions().mode())
        };
        #[cfg(not(unix))]
        let mode = None;
        let mut input = fs::File::open(&source)?;
        self.file(relative, &mut input, mode)
    }

    /// Every symlink — existing or dangling — must stay inside the root, and
    /// symlink loops are refused.
    fn verify(&self) -> Result<(), BridgeError> {
        let mut pending = vec![self.root.clone()];
        while let Some(directory) = pending.pop() {
            for entry in fs::read_dir(&directory)? {
                let path = entry?.path();
                let metadata = fs::symlink_metadata(&path)?;
                if metadata.file_type().is_symlink() {
                    self.verify_symlink(&path)?;
                } else if metadata.is_dir() {
                    pending.push(path);
                }
            }
        }
        Ok(())
    }

    fn verify_symlink(&self, path: &Path) -> Result<(), BridgeError> {
        let display_path = path.strip_prefix(&self.root).unwrap_or(path);
        let outside = || {
            BridgeError::Invalid(format!(
                "refusing an archive symlink that resolves outside the install directory: {}",
                display_path.display()
            ))
        };
        let mut current_rel: Vec<OsString> = display_path
            .parent()
            .into_iter()
            .flat_map(Path::components)
            .filter_map(|component| match component {
                Component::Normal(part) => Some(part.to_os_string()),
                _ => None,
            })
            .collect();
        let mut pending = VecDeque::new();
        push_link_steps(&mut pending, &fs::read_link(path)?);
        let mut hops: usize = 1;
        while let Some(step) = pending.pop_front() {
            match step {
                LinkStep::Escape => return Err(outside()),
                LinkStep::Parent => {
                    if current_rel.pop().is_none() {
                        return Err(outside());
                    }
                }
                LinkStep::Normal(part) => {
                    current_rel.push(part);
                    let mut disk_path = self.canonical_root.clone();
                    for segment in &current_rel {
                        disk_path.push(segment);
                    }
                    match fs::symlink_metadata(&disk_path) {
                        Ok(metadata) if metadata.file_type().is_symlink() => {
                            hops += 1;
                            if hops > MAX_SYMLINK_HOPS {
                                return Err(BridgeError::Invalid(format!(
                                    "refusing an archive symlink loop: {}",
                                    display_path.display()
                                )));
                            }
                            current_rel.pop();
                            push_link_steps(&mut pending, &fs::read_link(&disk_path)?);
                        }
                        Ok(_) => {}
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error.into()),
                    }
                }
            }
        }
        Ok(())
    }
}

enum LinkStep {
    Parent,
    Normal(OsString),
    Escape,
}

fn push_link_steps(pending: &mut VecDeque<LinkStep>, target: &Path) {
    for component in target.components().rev() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => pending.push_front(LinkStep::Parent),
            Component::Normal(part) => pending.push_front(LinkStep::Normal(part.to_os_string())),
            Component::RootDir | Component::Prefix(_) => pending.push_front(LinkStep::Escape),
        }
    }
}

fn extract_tar(reader: impl Read, root: &Path) -> Result<(), BridgeError> {
    let mut tree = SafeTree::new(root)?;
    let mut archive = tar::Archive::new(reader);
    for entry in archive.entries()? {
        let mut entry = entry?;
        let raw = entry.path()?.into_owned();
        let relative = archive_entry_path(&raw)?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        let kind = entry.header().entry_type();
        let mode = entry.header().mode().ok();
        if kind.is_dir() {
            tree.dir(&relative)?;
        } else if kind.is_symlink() || kind.is_hard_link() {
            let target = entry
                .link_name()?
                .ok_or_else(|| BridgeError::Invalid(format!("archive link {} has no target", raw.display())))?
                .into_owned();
            if kind.is_symlink() {
                tree.symlink(&relative, &target)?;
            } else {
                tree.hard_link(&relative, &target)?;
            }
        } else if kind.is_file() || kind == tar::EntryType::Continuous {
            tree.file(&relative, &mut entry, mode)?;
        }
        // Devices, FIFOs and other special entries have no place in an agent
        // build and are skipped.
    }
    tree.verify()
}

fn extract_zip(file: &mut fs::File, root: &Path) -> Result<(), BridgeError> {
    let mut tree = SafeTree::new(root)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| BridgeError::Invalid(format!("the archive is not a readable zip: {error}")))?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(BridgeError::Invalid(format!(
            "the archive holds more than {MAX_ARCHIVE_ENTRIES} entries"
        )));
    }
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| BridgeError::Invalid(format!("the zip archive is damaged: {error}")))?;
        let name = entry.name().to_owned();
        let relative = entry
            .enclosed_name()
            .ok_or_else(|| escapes(Path::new(&name)))?;
        let relative = archive_entry_path(&relative)?;
        if relative.as_os_str().is_empty() {
            continue;
        }
        if entry.is_dir() {
            tree.dir(&relative)?;
        } else if entry.is_symlink() {
            let mut target = String::new();
            (&mut entry).take(4096).read_to_string(&mut target)?;
            tree.symlink(&relative, Path::new(&target))?;
        } else {
            let mode = entry.unix_mode();
            tree.file(&relative, &mut entry, mode)?;
        }
    }
    tree.verify()
}

/// `@scope/name@1.2.3` → (`@scope/name`, `1.2.3`).
fn split_npm_spec(spec: &str) -> Option<(&str, &str)> {
    let at = spec.rfind('@').filter(|index| *index > 0)?;
    let (name, version) = (&spec[..at], &spec[at + 1..]);
    (!name.is_empty() && !version.is_empty()).then_some((name, version))
}

/// One npm name segment: no path syntax, no flag syntax.
fn npm_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 214
        && segment != "."
        && segment != ".."
        && segment.starts_with(|first: char| first.is_ascii_alphanumeric())
        && segment
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '.' | '_' | '~'))
}

/// An exact version: `1.2.3`, optionally `v`-prefixed, with an optional
/// pre-release or build suffix. Ranges, tags and URLs are refused.
fn exact_version(version: &str) -> bool {
    let version = version.strip_prefix('v').unwrap_or(version);
    let core_end = version.find(['-', '+']).unwrap_or(version.len());
    let (core, suffix) = version.split_at(core_end);
    let numbers: Vec<&str> = core.split('.').collect();
    numbers.len() == 3
        && numbers.iter().all(|part| !part.is_empty() && part.chars().all(|character| character.is_ascii_digit()))
        && suffix
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '+'))
}

/// A registry npm spec Bridge will hand to `npm`: a plain or scoped package
/// name at an exact version, so neither a flag, a URL, a path nor a `..` can
/// reach the command line or the `node_modules` path built from it.
fn valid_npm_spec(spec: &str) -> Option<(&str, &str)> {
    let (name, version) = split_npm_spec(spec)?;
    let name_ok = match name.strip_prefix('@') {
        Some(scoped) => scoped
            .split_once('/')
            .is_some_and(|(scope, package)| npm_segment(scope) && npm_segment(package)),
        None => npm_segment(name),
    };
    (name_ok && exact_version(version)).then_some((name, version))
}

/// A registry Python spec Bridge will hand to `uv`: `name==version` or
/// `name@version`, a PEP 508 name and a literal version.
fn valid_python_spec(spec: &str) -> Option<&str> {
    let (name, version) = spec.split_once("==").or_else(|| spec.split_once('@'))?;
    let name_ok = name.starts_with(|first: char| first.is_ascii_alphanumeric())
        && name.ends_with(|last: char| last.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '.' | '_'));
    let version_ok = version.starts_with(|first: char| first.is_ascii_digit())
        && version
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '+' | '!' | '_'));
    (name_ok && version_ok).then_some(name)
}

/// The command an installed npm package exposes for an agent, read from its
/// `package.json` `bin` field.
fn npm_bin_name(manifest: &serde_json::Value, package: &str, agent_id: &str) -> Option<String> {
    let unscoped = package.rsplit('/').next().unwrap_or(package);
    match manifest.get("bin")? {
        serde_json::Value::String(_) => Some(unscoped.to_owned()),
        serde_json::Value::Object(map) => {
            if map.contains_key(agent_id) {
                return Some(agent_id.to_owned());
            }
            if map.contains_key(unscoped) {
                return Some(unscoped.to_owned());
            }
            let targets: BTreeSet<&str> = map.values().filter_map(serde_json::Value::as_str).collect();
            if targets.len() == 1 {
                return map.keys().min().cloned();
            }
            None
        }
        _ => None,
    }
}

fn missing_runner(agent: &RegistryAgent, runner: &str, remedy: &str) -> BridgeError {
    BridgeError::Invalid(format!(
        "{} is published as a {runner} package and {runner} was not found. {remedy}",
        agent.name
    ))
}

fn install_npm(
    agent: &RegistryAgent,
    version_dir: &Path,
    toolchain: &dyn Toolchain,
    receipt: &mut AgentReceipt,
) -> Result<(), BridgeError> {
    let package = agent
        .distribution
        .npx
        .as_ref()
        .ok_or_else(|| BridgeError::Invalid(format!("{} has no npm package", agent.name)))?;
    let (name, _) = valid_npm_spec(&package.package).ok_or_else(|| {
        BridgeError::Invalid(format!(
            "{} names an npm package Bridge will not install: {:?} is not a package name at an exact version",
            agent.name, package.package
        ))
    })?;
    let npm = toolchain
        .resolve("npm")
        .ok_or_else(|| missing_runner(agent, "npm", "Install Node.js 18 or later from nodejs.org, then add the agent again."))?;
    fs::create_dir(version_dir)?;
    let mut command = Command::new(&npm);
    command
        .args(["install", "--prefix"])
        .arg(version_dir)
        .args(["--no-audit", "--no-fund", "--loglevel=error", "--omit=dev", "--"])
        .arg(&package.package)
        .env("npm_config_update_notifier", "false");
    toolchain.run(&mut command)?;
    let mut manifest_path = version_dir.join("node_modules");
    manifest_path.extend(name.split('/'));
    manifest_path.push("package.json");
    let mut raw = Vec::new();
    fs::File::open(&manifest_path)
        .map_err(|_| BridgeError::Invalid(format!("npm did not install {name}")))?
        .take(MAX_MANIFEST_BYTES)
        .read_to_end(&mut raw)?;
    let manifest: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|error| BridgeError::Invalid(format!("{name}'s package.json is unreadable: {error}")))?;
    let bin = npm_bin_name(&manifest, name, &agent.id).ok_or_else(|| {
        BridgeError::Invalid(format!("{name} does not say which of its commands starts the agent"))
    })?;
    if !npm_segment(&bin) {
        return Err(BridgeError::Invalid(format!("{name} names an unusable command {bin:?}")));
    }
    let executable_name = if cfg!(windows) { format!("{bin}.cmd") } else { bin };
    let relative = Path::new("node_modules").join(".bin").join(executable_name);
    receipt.executable = contained_command(version_dir, &relative, &agent.name)?;
    receipt.args = package.args.clone();
    receipt.env = package.env.clone();
    receipt.package = Some(package.package.clone());
    receipt.path_prepend = npm.parent().map(Path::to_path_buf).into_iter().collect();
    Ok(())
}

/// The console script a uv tool install exposes for an agent. Python tools
/// differ in how they spell it, so the package name is tried as written, with
/// `_` and `-` swapped, and as the agent id, before a lone script is accepted.
fn uv_script(bin: &Path, package: &str, agent_id: &str) -> Result<PathBuf, BridgeError> {
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let mut candidates = vec![
        package.to_owned(),
        package.replace('_', "-"),
        package.replace('-', "_"),
        package.to_ascii_lowercase(),
        agent_id.to_owned(),
    ];
    candidates.dedup();
    for candidate in candidates {
        let path = bin.join(format!("{candidate}{suffix}"));
        if fs::symlink_metadata(&path).is_ok() {
            return Ok(path);
        }
    }
    let scripts: Vec<PathBuf> = fs::read_dir(bin)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| !cfg!(windows) || path.extension().is_some_and(|extension| extension == "exe"))
        .collect();
    match scripts.as_slice() {
        [only] => Ok(only.clone()),
        _ => Err(BridgeError::Invalid(format!(
            "{package} installed {} commands and none is named {package}",
            scripts.len()
        ))),
    }
}

fn install_uv(
    agent: &RegistryAgent,
    version_dir: &Path,
    toolchain: &dyn Toolchain,
    receipt: &mut AgentReceipt,
) -> Result<(), BridgeError> {
    let package = agent
        .distribution
        .uvx
        .as_ref()
        .ok_or_else(|| BridgeError::Invalid(format!("{} has no Python package", agent.name)))?;
    let name = valid_python_spec(&package.package).ok_or_else(|| {
        BridgeError::Invalid(format!(
            "{} names a Python package Bridge will not install: {:?} is not a package name at an exact version",
            agent.name, package.package
        ))
    })?;
    let uv = toolchain.resolve("uv").ok_or_else(|| {
        missing_runner(agent, "uv", "Install uv from docs.astral.sh/uv, then add the agent again.")
    })?;
    let tools = version_dir.join("tools");
    let bin = version_dir.join("bin");
    fs::create_dir(version_dir)?;
    fs::create_dir(&tools)?;
    fs::create_dir(&bin)?;
    let mut command = Command::new(&uv);
    command
        .args(["tool", "install", "--force", "--"])
        .arg(&package.package)
        .env("UV_TOOL_DIR", &tools)
        .env("UV_TOOL_BIN_DIR", &bin);
    toolchain.run(&mut command)?;
    let script = uv_script(&bin, name, &agent.id)?;
    receipt.executable = contained_command(version_dir, script.strip_prefix(version_dir).unwrap_or(&script), &agent.name)?;
    receipt.args = package.args.clone();
    receipt.env = package.env.clone();
    receipt.package = Some(package.package.clone());
    receipt.path_prepend = uv.parent().map(Path::to_path_buf).into_iter().collect();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp_registry::{BinaryBuild, Distribution, PackageDistribution};
    use std::cell::RefCell;

    struct Fixed(Vec<u8>);

    impl ArchiveSource for Fixed {
        fn fetch(&self, _url: &str, sink: &mut dyn Write, limit: u64) -> Result<u64, BridgeError> {
            if self.0.len() as u64 > limit {
                return Err(BridgeError::Invalid("too large".into()));
            }
            sink.write_all(&self.0)?;
            Ok(self.0.len() as u64)
        }
    }

    struct NoNetwork;

    impl ArchiveSource for NoNetwork {
        fn fetch(&self, url: &str, _sink: &mut dyn Write, _limit: u64) -> Result<u64, BridgeError> {
            panic!("no download expected, asked for {url}")
        }
    }

    #[derive(Default)]
    struct FakeToolchain {
        missing: bool,
        fail: bool,
        ran: RefCell<Vec<Vec<String>>>,
        npm_manifest: Option<serde_json::Value>,
    }

    impl Toolchain for FakeToolchain {
        fn resolve(&self, name: &str) -> Option<PathBuf> {
            (!self.missing).then(|| PathBuf::from(format!("/opt/tools/bin/{name}")))
        }

        fn run(&self, command: &mut Command) -> Result<(), BridgeError> {
            let args: Vec<String> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
            self.ran.borrow_mut().push(args.clone());
            if self.fail {
                return Err(BridgeError::Invalid("npm ERR! network timeout".into()));
            }
            if args.first().map(String::as_str) == Some("install") {
                let prefix = PathBuf::from(&args[2]);
                let spec = args.last().unwrap();
                let (name, _) = split_npm_spec(spec).unwrap();
                let package = prefix.join("node_modules").join(name);
                fs::create_dir_all(&package).unwrap();
                fs::write(package.join("package.json"), self.npm_manifest.clone().unwrap().to_string()).unwrap();
                let bins = prefix.join("node_modules").join(".bin");
                fs::create_dir_all(&bins).unwrap();
                fs::write(bins.join("fake-agent"), "#!/usr/bin/env node\n").unwrap();
            } else {
                let bin = command
                    .get_envs()
                    .find(|(key, _)| *key == "UV_TOOL_BIN_DIR")
                    .and_then(|(_, value)| value)
                    .map(PathBuf::from)
                    .unwrap();
                fs::write(bin.join("minion-code"), "#!/bin/sh\n").unwrap();
            }
            Ok(())
        }
    }

    fn agent(id: &str) -> RegistryAgent {
        RegistryAgent {
            id: id.into(),
            name: format!("Agent {id}"),
            version: "1.2.3".into(),
            description: "test agent".into(),
            repository: None,
            website: None,
            authors: vec!["Test".into()],
            license: "MIT".into(),
            icon: None,
            distribution: Distribution::default(),
        }
    }

    fn binary_agent(id: &str, archive: &str, cmd: &str, sha256: Option<String>) -> RegistryAgent {
        let mut agent = agent(id);
        agent.distribution.binary.insert(
            PlatformTarget::DarwinAarch64,
            BinaryBuild {
                archive: archive.into(),
                cmd: cmd.into(),
                args: vec!["acp".into()],
                env: BTreeMap::new(),
                sha256,
            },
        );
        agent
    }

    fn sha(bytes: &[u8]) -> String {
        hex_lower(&Sha256::digest(bytes))
    }

    fn tar_gz(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (path, body) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn tar_bz2(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast()));
        for (path, body) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, path, *body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (path, body) in files {
            writer
                .start_file(*path, zip::write::SimpleFileOptions::default().unix_permissions(0o644))
                .unwrap();
            writer.write_all(body).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    /// A tar whose single entry is named with raw bytes, bypassing the
    /// builder's own refusal of `..`, the way a hostile archive would be.
    fn hostile_tar_gz(name: &str) -> Vec<u8> {
        let body = b"pwned";
        let mut header = tar::Header::new_old();
        header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
        header.set_size(body.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        builder.append(&header, &body[..]).unwrap();
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn install_fixed(data: &Path, agent: &RegistryAgent, bytes: Vec<u8>) -> Result<AgentReceipt, BridgeError> {
        install_with(data, agent, Some("2026-12-01T00:00:00Z"), &Fixed(bytes), &FakeToolchain::default(), Some(PlatformTarget::DarwinAarch64))
    }

    #[test]
    fn distribution_prefers_binary_then_npx_then_uvx() {
        let mut both = binary_agent("kilo", "https://example.com/k.tar.gz", "./kilo", None);
        both.distribution.npx = Some(PackageDistribution { package: "@kilocode/cli@1.0.0".into(), args: vec![], env: BTreeMap::new() });
        both.distribution.uvx = Some(PackageDistribution { package: "kilo==1.0.0".into(), args: vec![], env: BTreeMap::new() });
        assert_eq!(choose_distribution_for(&both, Some(PlatformTarget::DarwinAarch64)), Some(DistributionKind::Binary));
        assert_eq!(choose_distribution_for(&both, Some(PlatformTarget::WindowsAarch64)), Some(DistributionKind::Npx));
        both.distribution.npx = None;
        assert_eq!(choose_distribution_for(&both, Some(PlatformTarget::WindowsAarch64)), Some(DistributionKind::Uvx));
        both.distribution.uvx = None;
        assert_eq!(choose_distribution_for(&both, Some(PlatformTarget::WindowsAarch64)), None);
        assert_eq!(choose_distribution_for(&both, None), None);
    }

    #[test]
    fn binary_with_wrong_sha256_is_refused_and_leaves_nothing() {
        let data = tempfile::tempdir().unwrap();
        let bytes = tar_gz(&[("agent", b"#!/bin/sh\necho hi\n")]);
        let agent = binary_agent("amp-acp", "https://example.com/a.tar.gz", "./agent", Some("0".repeat(64)));
        let error = install_fixed(data.path(), &agent, bytes).unwrap_err().to_string();
        assert!(error.contains("integrity check"), "{error}");
        assert!(read_receipt(data.path(), "amp-acp").is_none());
        let leftovers: Vec<_> = fs::read_dir(agents_root(data.path()).join("amp-acp")).unwrap().filter_map(Result::ok).collect();
        assert!(leftovers.is_empty(), "left {leftovers:?}");
    }

    #[test]
    fn binary_without_sha256_installs() {
        let data = tempfile::tempdir().unwrap();
        let bytes = tar_gz(&[("bin/agent", b"#!/bin/sh\n")]);
        let agent = binary_agent("devin", "https://example.com/d.tar.gz", "./bin/agent", None);
        let receipt = install_fixed(data.path(), &agent, bytes.clone()).unwrap();
        assert_eq!(receipt.distribution, DistributionKind::Binary);
        assert_eq!(receipt.sha256, Some(sha(&bytes)));
        assert_eq!(receipt.args, vec!["acp".to_owned()]);
        assert_eq!(read_receipt(data.path(), "devin"), Some(receipt.clone()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_ne!(fs::metadata(&receipt.executable).unwrap().permissions().mode() & 0o111, 0);
        }
    }

    #[test]
    fn tar_gz_zip_tar_bz2_and_raw_archives_install() {
        let body: &[u8] = b"#!/bin/sh\necho agent\n";
        for (url, bytes, cmd) in [
            ("https://example.com/a.tar.gz", tar_gz(&[("dir/agent", body)]), "./dir/agent"),
            ("https://example.com/a.tgz?x=1", tar_gz(&[("agent", body)]), "./agent"),
            ("https://example.com/a.tar.bz2", tar_bz2(&[("agent", body)]), "./agent"),
            ("https://example.com/a.zip", zip_of(&[("nested/agent", body)]), "./nested/agent"),
            ("https://example.com/muse", body.to_vec(), "./muse"),
        ] {
            let data = tempfile::tempdir().unwrap();
            let agent = binary_agent("goose", url, cmd, Some(sha(&bytes)));
            let receipt = install_fixed(data.path(), &agent, bytes).unwrap_or_else(|error| panic!("{url}: {error}"));
            assert_eq!(fs::read(&receipt.executable).unwrap(), body, "{url}");
        }
    }

    #[test]
    fn archive_entry_escaping_the_root_is_refused() {
        let data = tempfile::tempdir().unwrap();
        let bytes = hostile_tar_gz("../../escaped");
        let agent = binary_agent("vtcode", "https://example.com/v.tar.gz", "./vtcode", None);
        let error = install_fixed(data.path(), &agent, bytes).unwrap_err().to_string();
        assert!(error.contains("escapes the install directory"), "{error}");
        assert!(!data.path().join("acp-agents/escaped").exists());
        assert!(!data.path().join("escaped").exists());

        assert!(check_link_target(Path::new("a/link"), Path::new("../../etc/passwd")).is_err());
        assert!(check_link_target(Path::new("a/link"), Path::new("/etc/passwd")).is_err());
        assert!(check_link_target(Path::new("a/b/link"), Path::new("../target")).is_ok());
    }

    #[test]
    fn cmd_outside_the_root_is_refused() {
        let data = tempfile::tempdir().unwrap();
        let bytes = tar_gz(&[("agent", b"x")]);
        for cmd in ["../agent", "/bin/sh"] {
            let agent = binary_agent("stakpak", "https://example.com/s.tar.gz", cmd, None);
            let error = install_fixed(data.path(), &agent, bytes.clone()).unwrap_err().to_string();
            assert!(error.contains("outside its install directory"), "{cmd}: {error}");
        }
        let agent = binary_agent("stakpak", "https://example.com/s.tar.gz", "./missing", None);
        let error = install_fixed(data.path(), &agent, bytes).unwrap_err().to_string();
        assert!(error.contains("does not contain its command"), "{error}");
    }

    #[test]
    fn non_https_archives_are_refused_before_download() {
        let data = tempfile::tempdir().unwrap();
        let agent = binary_agent("harn", "http://example.com/h.tar.gz", "./harn", None);
        let error = install_with(data.path(), &agent, None, &NoNetwork, &FakeToolchain::default(), Some(PlatformTarget::DarwinAarch64))
            .unwrap_err()
            .to_string();
        assert!(error.contains("non-HTTPS"), "{error}");
    }

    #[test]
    fn reinstall_replaces_the_version_atomically() {
        let data = tempfile::tempdir().unwrap();
        let first = tar_gz(&[("agent", b"one")]);
        let mut agent = binary_agent("goose", "https://example.com/g.tar.gz", "./agent", None);
        let one = install_fixed(data.path(), &agent, first).unwrap();
        // A failed update keeps the working install and its receipt.
        agent.version = "2.0.0".into();
        agent.distribution.binary.get_mut(&PlatformTarget::DarwinAarch64).unwrap().sha256 = Some("f".repeat(64));
        assert!(install_fixed(data.path(), &agent, tar_gz(&[("agent", b"two")])).is_err());
        assert_eq!(read_receipt(data.path(), "goose"), Some(one.clone()));
        assert_eq!(fs::read(&one.executable).unwrap(), b"one");
        // A good update moves the receipt and keeps the previous version for a
        // session still running on it.
        agent.distribution.binary.get_mut(&PlatformTarget::DarwinAarch64).unwrap().sha256 = None;
        let two = install_fixed(data.path(), &agent, tar_gz(&[("agent", b"two")])).unwrap();
        assert_eq!(read_receipt(data.path(), "goose").unwrap().version, "2.0.0");
        assert_eq!(fs::read(&two.executable).unwrap(), b"two");
        assert!(one.executable.exists());
        // A third version prunes the first.
        agent.version = "3.0.0".into();
        install_fixed(data.path(), &agent, tar_gz(&[("agent", b"three")])).unwrap();
        assert!(!one.install_dir.exists());
        assert!(two.install_dir.exists());
        // Reinstalling the live version goes to a new directory and leaves
        // the copy a running session uses alone until the receipt moves.
        let three = read_receipt(data.path(), "goose").unwrap();
        let again = install_fixed(data.path(), &agent, tar_gz(&[("agent", b"three-again")])).unwrap();
        assert_eq!(fs::read(&again.executable).unwrap(), b"three-again");
        assert_ne!(again.install_dir, three.install_dir);
        assert_eq!(fs::read(&three.executable).unwrap(), b"three");
    }

    #[test]
    fn uninstall_removes_the_agent_dir_and_receipt() {
        let data = tempfile::tempdir().unwrap();
        let agent = binary_agent("corust-agent", "https://example.com/c.tar.gz", "./agent", None);
        install_fixed(data.path(), &agent, tar_gz(&[("agent", b"x")])).unwrap();
        uninstall(data.path(), "corust-agent").unwrap();
        assert!(read_receipt(data.path(), "corust-agent").is_none());
        assert!(!agents_root(data.path()).join("corust-agent").exists());
        assert!(uninstall(data.path(), "corust-agent").is_err());
        assert!(uninstall(data.path(), "../x").is_err());
    }

    #[test]
    fn builtin_aliases_are_never_installed() {
        let data = tempfile::tempdir().unwrap();
        let agent = binary_agent("claude-acp", "https://example.com/c.zip", "./claude", None);
        let error = install_with(data.path(), &agent, None, &NoNetwork, &FakeToolchain::default(), Some(PlatformTarget::DarwinAarch64))
            .unwrap_err()
            .to_string();
        assert!(error.contains("built into Bridge"), "{error}");
    }

    #[test]
    fn missing_package_runner_names_the_tool() {
        let data = tempfile::tempdir().unwrap();
        let mut npm_agent = agent("gemini");
        npm_agent.distribution.npx = Some(PackageDistribution { package: "@google/gemini-cli@0.71.1".into(), args: vec!["--acp".into()], env: BTreeMap::new() });
        let missing = FakeToolchain { missing: true, ..FakeToolchain::default() };
        let error = install_with(data.path(), &npm_agent, None, &NoNetwork, &missing, Some(PlatformTarget::DarwinAarch64)).unwrap_err().to_string();
        assert!(error.contains("npm was not found") && error.contains("Node.js"), "{error}");
        let mut uv_agent = agent("fast-agent");
        uv_agent.distribution.uvx = Some(PackageDistribution { package: "fast-agent-acp==0.10.66".into(), args: vec![], env: BTreeMap::new() });
        let error = install_with(data.path(), &uv_agent, None, &NoNetwork, &missing, Some(PlatformTarget::DarwinAarch64)).unwrap_err().to_string();
        assert!(error.contains("uv was not found"), "{error}");
        assert!(read_receipt(data.path(), "gemini").is_none());
    }

    #[test]
    fn npm_bin_resolution_reads_the_package_manifest() {
        let manifest = serde_json::json!({"name": "@scope/fake", "bin": {"fake-agent": "dist/cli.js"}});
        assert_eq!(npm_bin_name(&manifest, "@scope/fake", "other"), Some("fake-agent".into()));
        let many = serde_json::json!({"bin": {"a": "a.js", "b": "b.js", "qwen": "q.js"}});
        assert_eq!(npm_bin_name(&many, "@qwen-code/qwen-code", "qwen-code"), None);
        assert_eq!(npm_bin_name(&many, "@x/qwen", "qwen-code"), Some("qwen".into()));
        let string = serde_json::json!({"bin": "cli.js"});
        assert_eq!(npm_bin_name(&string, "@scope/tool", "id"), Some("tool".into()));
        assert_eq!(split_npm_spec("@scope/name@1.2.3"), Some(("@scope/name", "1.2.3")));
        assert_eq!(split_npm_spec("plain@0.1.0"), Some(("plain", "0.1.0")));
        assert_eq!(split_npm_spec("@scope/name"), None);

        let data = tempfile::tempdir().unwrap();
        let mut npm_agent = agent("glm-acp-agent");
        npm_agent.distribution.npx = Some(PackageDistribution { package: "@scope/fake@1.0.0".into(), args: vec!["acp".into()], env: BTreeMap::new() });
        let toolchain = FakeToolchain { npm_manifest: Some(manifest), ..FakeToolchain::default() };
        let receipt = install_with(data.path(), &npm_agent, None, &NoNetwork, &toolchain, Some(PlatformTarget::DarwinAarch64)).unwrap();
        assert_eq!(receipt.distribution, DistributionKind::Npx);
        assert!(receipt.executable.ends_with("node_modules/.bin/fake-agent"));
        assert_eq!(receipt.path_prepend, vec![PathBuf::from("/opt/tools/bin")]);
        assert_eq!(receipt.package.as_deref(), Some("@scope/fake@1.0.0"));
        let ran = toolchain.ran.borrow();
        assert_eq!(ran[0][0], "install");
        assert!(ran[0].contains(&"@scope/fake@1.0.0".to_owned()));
    }

    #[test]
    fn uv_install_uses_bridge_owned_tool_dirs() {
        let data = tempfile::tempdir().unwrap();
        let mut uv_agent = agent("minion-code");
        uv_agent.distribution.uvx = Some(PackageDistribution { package: "minion-code@0.1.44".into(), args: vec!["acp".into()], env: BTreeMap::new() });
        let toolchain = FakeToolchain::default();
        let receipt = install_with(data.path(), &uv_agent, None, &NoNetwork, &toolchain, Some(PlatformTarget::DarwinAarch64)).unwrap();
        assert_eq!(receipt.distribution, DistributionKind::Uvx);
        assert!(receipt.executable.ends_with("bin/minion-code"));
        assert!(receipt.executable.starts_with(agents_root(data.path())));
        assert_eq!(toolchain.ran.borrow()[0][..3], ["tool", "install", "--force"]);
    }

    fn zip_with(build: impl FnOnce(&mut zip::ZipWriter<std::io::Cursor<Vec<u8>>>)) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        build(&mut writer);
        writer.finish().unwrap().into_inner()
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_chain_cannot_write_outside_the_root() {
        // Each link passes the lexical check on its own; together they would
        // turn `root/escape` into a link to `data/outside` and then write
        // through it. The second link's parent is a symlink, so it is refused.
        let data = tempfile::tempdir().unwrap();
        let options = || zip::write::SimpleFileOptions::default();
        let bytes = zip_with(|writer| {
            writer.add_symlink("a/b/c/d", "../../..", options()).unwrap();
            writer.add_symlink("a/b/c/d/escape", "../../../outside", options()).unwrap();
            writer.start_file("escape", options()).unwrap();
            writer.write_all(b"pwned").unwrap();
            writer.add_directory("escape/newdir/", options()).unwrap();
            writer.start_file("agent", options()).unwrap();
            writer.write_all(b"#!/bin/sh\n").unwrap();
        });
        let agent = binary_agent("dirac", "https://example.com/d.zip", "./agent", None);
        let error = install_fixed(data.path(), &agent, bytes).unwrap_err().to_string();
        assert!(error.contains("escapes the install directory"), "{error}");
        assert!(fs::symlink_metadata(data.path().join("outside")).is_err());
        assert!(fs::symlink_metadata(data.path().join("acp-agents/outside")).is_err());
        assert!(read_receipt(data.path(), "dirac").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_climbs_through_another_link_is_caught_after_extraction() {
        let root = tempfile::tempdir().unwrap();
        let mut tree = SafeTree::new(root.path()).unwrap();
        tree.dir(Path::new("a")).unwrap();
        // `a/s` points at the root, so `a/s/..` is the root's parent, even
        // though the second link looks contained when read lexically.
        tree.symlink(Path::new("a/s"), Path::new("..")).unwrap();
        tree.symlink(Path::new("x"), Path::new("a/s/..")).unwrap();
        let error = tree.verify().unwrap_err().to_string();
        assert!(error.contains("resolves outside"), "{error}");
        // A file never replaces a link by writing through it.
        tree.symlink(Path::new("y"), Path::new("a")).unwrap();
        tree.file(Path::new("y"), &mut &b"data"[..], None).unwrap();
        assert!(fs::symlink_metadata(root.path().join("y")).unwrap().is_file());
        assert!(fs::read_dir(root.path().join("a")).unwrap().all(|entry| entry.unwrap().file_name() == "s"));
    }

    #[cfg(unix)]
    #[test]
    fn dangling_escaping_symlinks_and_loops_are_refused() {
        // Dangling symlink that climbs outside the root through another link.
        let root = tempfile::tempdir().unwrap();
        let mut tree = SafeTree::new(root.path()).unwrap();
        tree.dir(Path::new("a")).unwrap();
        tree.symlink(Path::new("a/s"), Path::new("..")).unwrap();
        tree.symlink(Path::new("x"), Path::new("a/s/../nonexistent_outside")).unwrap();
        let error = tree.verify().unwrap_err().to_string();
        assert!(error.contains("resolves outside"), "{error}");

        // Dangling symlink that stays inside the root is allowed.
        let root = tempfile::tempdir().unwrap();
        let mut tree = SafeTree::new(root.path()).unwrap();
        tree.dir(Path::new("a")).unwrap();
        tree.symlink(Path::new("a/s"), Path::new("..")).unwrap();
        tree.symlink(Path::new("a/dangling"), Path::new("s/missing_inside")).unwrap();
        tree.verify().unwrap();

        // A symlink loop is refused rather than silently ignored.
        let root = tempfile::tempdir().unwrap();
        let mut tree = SafeTree::new(root.path()).unwrap();
        tree.dir(Path::new("a")).unwrap();
        tree.symlink(Path::new("a/one"), Path::new("two")).unwrap();
        tree.symlink(Path::new("a/two"), Path::new("one")).unwrap();
        let error = tree.verify().unwrap_err().to_string();
        assert!(error.contains("symlink loop"), "{error}");

        // An absolute symlink on disk is also refused by verify() directly.
        let root = tempfile::tempdir().unwrap();
        let tree = SafeTree::new(root.path()).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", root.path().join("abs")).unwrap();
        let error = tree.verify().unwrap_err().to_string();
        assert!(error.contains("resolves outside"), "{error}");

        // Randomized symlink-chain fuzz: any chain whose resolved target stays
        // within root passes, and any chain that climbs out is refused.
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for case in 0..50 {
            let root = tempfile::tempdir().unwrap();
            let mut tree = SafeTree::new(root.path()).unwrap();
            let depth = (next() % 3) as usize + 1;
            let mut dir = PathBuf::new();
            for level in 0..depth {
                dir.push(format!("d{level}"));
                tree.dir(&dir).unwrap();
            }
            let climbs_to_root = vec![".."; depth].join("/");
            let link_to_root = dir.join("to_root");
            tree.symlink(&link_to_root, Path::new(&climbs_to_root)).unwrap();
            let extra_up = (next() % 2) == 0;
            let tail = if extra_up { "../escaped_missing" } else { "./inside_missing" };
            let target = link_to_root.join(tail);
            tree.symlink(Path::new("probe"), &target).unwrap();
            let outcome = tree.verify();
            assert_eq!(outcome.is_err(), extra_up, "case {case} depth={depth} extra_up={extra_up}: {outcome:?}");
        }
    }

    #[test]
    fn extraction_is_bounded_in_bytes_and_entries() {
        let root = tempfile::tempdir().unwrap();
        let mut tree = SafeTree::with_limits(root.path(), 1024, 3).unwrap();
        let error = tree.file(Path::new("bomb"), &mut std::io::repeat(0).take(4096), None).unwrap_err().to_string();
        assert!(error.contains("more than 1024 bytes"), "{error}");
        let mut tree = SafeTree::with_limits(root.path(), 1024, 3).unwrap();
        for name in ["one", "two", "three"] {
            tree.dir(Path::new(name)).unwrap();
        }
        let error = tree.dir(Path::new("four")).unwrap_err().to_string();
        assert!(error.contains("more than 3 entries"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn setuid_setgid_and_sticky_bits_are_dropped() {
        use std::os::unix::fs::PermissionsExt;
        let data = tempfile::tempdir().unwrap();
        let bytes = zip_with(|writer| {
            writer
                .start_file("agent", zip::write::SimpleFileOptions::default().unix_permissions(0o7755))
                .unwrap();
            writer.write_all(b"#!/bin/sh\n").unwrap();
        });
        let agent = binary_agent("kimchi", "https://example.com/k.zip", "./agent", None);
        let receipt = install_fixed(data.path(), &agent, bytes).unwrap();
        let mode = fs::metadata(&receipt.executable).unwrap().permissions().mode();
        assert_eq!(mode & 0o7000, 0, "mode {mode:o}");
        assert_eq!(mode & 0o755, 0o755);
    }

    #[test]
    fn the_download_format_is_read_from_its_bytes() {
        assert_eq!(ArchiveFormat::of_head(&[0x1f, 0x8b, 8, 0]).unwrap(), ArchiveFormat::Gzip);
        assert_eq!(ArchiveFormat::of_head(b"BZh91AY").unwrap(), ArchiveFormat::Bzip2);
        assert_eq!(ArchiveFormat::of_head(b"PK\x03\x04").unwrap(), ArchiveFormat::Zip);
        assert_eq!(ArchiveFormat::of_head(b"\x7fELF\x02").unwrap(), ArchiveFormat::Executable);
        assert_eq!(ArchiveFormat::of_head(&[0xcf, 0xfa, 0xed, 0xfe]).unwrap(), ArchiveFormat::Executable);
        assert_eq!(ArchiveFormat::of_head(b"#!/bin/sh").unwrap(), ArchiveFormat::Executable);
        let xz = ArchiveFormat::of_head(&[0xfd, b'7', b'z', b'X', b'Z', 0, 0]).unwrap_err().to_string();
        assert!(xz.contains("xz"), "{xz}");
        assert!(ArchiveFormat::of_head(&[0x28, 0xb5, 0x2f, 0xfd]).is_err());
        assert!(ArchiveFormat::of_head(b"<html>").is_err());
        // A URL that names one format and serves another is installed by
        // what it served, and a non-executable is never installed as `cmd`.
        let data = tempfile::tempdir().unwrap();
        let agent = binary_agent("vtcode", "https://example.com/v", "./vtcode", None);
        let error = install_fixed(data.path(), &agent, b"not an executable".to_vec()).unwrap_err().to_string();
        assert!(error.contains("neither an archive"), "{error}");
        let tarball = tar_gz(&[("vtcode", b"#!/bin/sh\n")]);
        let agent = binary_agent("vtcode", "https://example.com/download?id=7", "./vtcode", None);
        install_fixed(data.path(), &agent, tarball).unwrap();
    }

    #[test]
    fn package_specs_must_be_a_name_at_an_exact_version() {
        for good in ["@google/gemini-cli@0.71.1", "cline@3.0.76", "@agentclientprotocol/claude-agent-acp@0.113.0", "pi-acp@0.0.35", "x@1.2.3-rc.1"] {
            assert!(valid_npm_spec(good).is_some(), "{good}");
        }
        for bad in [
            "--registry=https://evil.example/@1.0.0",
            "-g@1.0.0",
            "git+https://github.com/x/y@1.0.0",
            "file:../../../etc@1.0.0",
            "@../../evil/pkg@1.0.0",
            "@scope/../pkg@1.0.0",
            "pkg@^1.0.0",
            "pkg@latest",
            "pkg@1.0",
            "pkg",
        ] {
            assert!(valid_npm_spec(bad).is_none(), "{bad}");
        }
        assert_eq!(valid_python_spec("fast-agent-acp==0.10.66"), Some("fast-agent-acp"));
        assert_eq!(valid_python_spec("minion-code@0.1.44"), Some("minion-code"));
        for bad in ["--index-url=https://evil==1.0", "pkg==>=1.0", "pkg", "../pkg==1.0", "pkg==1.0 --pre"] {
            assert!(valid_python_spec(bad).is_none(), "{bad}");
        }
        // Every package the live catalog publishes passes.
        let index = acp_registry::parse_index(include_str!("../../../testing/fixtures/acp-registry-v1.json")).unwrap();
        for agent in &index.agents {
            if let Some(npx) = &agent.distribution.npx {
                assert!(valid_npm_spec(&npx.package).is_some(), "{}", npx.package);
            }
            if let Some(uvx) = &agent.distribution.uvx {
                assert!(valid_python_spec(&uvx.package).is_some(), "{}", uvx.package);
            }
        }
        // A refused spec never reaches the package manager.
        let data = tempfile::tempdir().unwrap();
        let mut hostile = agent("hostile");
        hostile.distribution.npx = Some(PackageDistribution { package: "--prefix=/@1.0.0".into(), args: vec![], env: BTreeMap::new() });
        let toolchain = FakeToolchain::default();
        let error = install_with(data.path(), &hostile, None, &NoNetwork, &toolchain, Some(PlatformTarget::DarwinAarch64)).unwrap_err().to_string();
        assert!(error.contains("will not install"), "{error}");
        assert!(toolchain.ran.borrow().is_empty());
    }

    #[test]
    fn a_failed_reinstall_of_the_same_version_keeps_the_live_copy() {
        let data = tempfile::tempdir().unwrap();
        let mut npm_agent = agent("qwen-code");
        npm_agent.distribution.npx = Some(PackageDistribution { package: "@scope/fake@1.0.0".into(), args: vec![], env: BTreeMap::new() });
        let manifest = serde_json::json!({"bin": {"fake-agent": "cli.js"}});
        let working = FakeToolchain { npm_manifest: Some(manifest.clone()), ..FakeToolchain::default() };
        let first = install_with(data.path(), &npm_agent, None, &NoNetwork, &working, Some(PlatformTarget::DarwinAarch64)).unwrap();
        let broken = FakeToolchain { npm_manifest: Some(manifest), fail: true, ..FakeToolchain::default() };
        let error = install_with(data.path(), &npm_agent, None, &NoNetwork, &broken, Some(PlatformTarget::DarwinAarch64)).unwrap_err().to_string();
        assert!(error.contains("network timeout"), "{error}");
        assert_eq!(read_receipt(data.path(), "qwen-code"), Some(first.clone()));
        assert!(first.executable.exists());
        let directories: Vec<_> = fs::read_dir(agents_root(data.path()).join("qwen-code"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.path().is_dir())
            .collect();
        assert_eq!(directories.len(), 1, "the failed attempt left {directories:?}");
    }

    #[test]
    fn uv_scripts_are_found_under_the_names_python_tools_use() {
        let bin = tempfile::tempdir().unwrap();
        fs::write(bin.path().join("fast-agent"), "").unwrap();
        fs::write(bin.path().join("fast-agent-helper"), "").unwrap();
        assert_eq!(uv_script(bin.path(), "fast_agent", "other").unwrap(), bin.path().join("fast-agent"));
        fs::write(bin.path().join("minion"), "").unwrap();
        assert_eq!(uv_script(bin.path(), "nothing", "minion").unwrap(), bin.path().join("minion"));
        assert!(uv_script(bin.path(), "nothing", "else").is_err());
    }

    #[test]
    fn a_receipt_whose_directory_is_outside_the_agent_is_not_an_install() {
        let data = tempfile::tempdir().unwrap();
        let agent = binary_agent("harn", "https://example.com/h.tar.gz", "./harn", None);
        let mut receipt = install_fixed(data.path(), &agent, tar_gz(&[("harn", b"#!/bin/sh\n")])).unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        receipt.install_dir = elsewhere.path().to_path_buf();
        write_receipt(data.path(), &receipt).unwrap();
        assert!(read_receipt(data.path(), "harn").is_none());
    }

    #[test]
    fn receipts_round_trip_and_a_corrupt_one_is_skipped() {
        let data = tempfile::tempdir().unwrap();
        let agent = binary_agent("kiro", "https://example.com/k.tar.gz", "./kiro", None);
        let receipt = install_fixed(data.path(), &agent, tar_gz(&[("kiro", b"x")])).unwrap();
        let corrupt = agents_root(data.path()).join("broken");
        fs::create_dir_all(&corrupt).unwrap();
        fs::write(corrupt.join("receipt.json"), b"{not json").unwrap();
        // A receipt claiming another agent's id, or an executable outside its
        // own directory, is not an install.
        let foreign = agents_root(data.path()).join("foreign");
        fs::create_dir_all(&foreign).unwrap();
        let mut lying = receipt.clone();
        lying.agent_id = "foreign".into();
        fs::write(foreign.join("receipt.json"), serde_json::to_vec(&lying).unwrap()).unwrap();
        assert_eq!(read_receipts(data.path()), vec![receipt]);
    }
}
