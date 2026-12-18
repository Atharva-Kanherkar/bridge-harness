use crate::BridgeError;
use serde::{
    de::{IgnoredAny, SeqAccess, Visitor},
    Deserialize, Deserializer, Serialize,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub const REGISTRY_INDEX_URL: &str =
    "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

const MAX_REGISTRY_DOCUMENT_BYTES: u64 = 5 * 1024 * 1024;

const MAX_CACHE_FILE_BYTES: u64 = MAX_REGISTRY_DOCUMENT_BYTES * 6 + 64 * 1024;

const MAX_REGISTRY_AGENTS: usize = 512;

static REFRESH_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum PlatformTarget {
    #[serde(rename = "darwin-aarch64")]
    DarwinAarch64,
    #[serde(rename = "darwin-x86_64")]
    DarwinX86_64,
    #[serde(rename = "linux-aarch64")]
    LinuxAarch64,
    #[serde(rename = "linux-x86_64")]
    LinuxX86_64,
    #[serde(rename = "windows-aarch64")]
    WindowsAarch64,
    #[serde(rename = "windows-x86_64")]
    WindowsX86_64,
}

impl PlatformTarget {
    pub fn as_key(self) -> &'static str {
        match self {
            Self::DarwinAarch64 => "darwin-aarch64",
            Self::DarwinX86_64 => "darwin-x86_64",
            Self::LinuxAarch64 => "linux-aarch64",
            Self::LinuxX86_64 => "linux-x86_64",
            Self::WindowsAarch64 => "windows-aarch64",
            Self::WindowsX86_64 => "windows-x86_64",
        }
    }

    fn from_key(key: &str) -> Option<Self> {
        match key {
            "darwin-aarch64" => Some(Self::DarwinAarch64),
            "darwin-x86_64" => Some(Self::DarwinX86_64),
            "linux-aarch64" => Some(Self::LinuxAarch64),
            "linux-x86_64" => Some(Self::LinuxX86_64),
            "windows-aarch64" => Some(Self::WindowsAarch64),
            "windows-x86_64" => Some(Self::WindowsX86_64),
            _ => None,
        }
    }

    pub fn current() -> Option<Self> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => Some(Self::DarwinAarch64),
            ("macos", "x86_64") => Some(Self::DarwinX86_64),
            ("linux", "aarch64") => Some(Self::LinuxAarch64),
            ("linux", "x86_64") => Some(Self::LinuxX86_64),
            ("windows", "aarch64") => Some(Self::WindowsAarch64),
            ("windows", "x86_64") => Some(Self::WindowsX86_64),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryBuild {
    pub archive: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub cmd: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageDistribution {
    pub package: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Distribution {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub npx: Option<PackageDistribution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uvx: Option<PackageDistribution>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub binary: BTreeMap<PlatformTarget, BinaryBuild>,
}

impl Distribution {
    pub fn is_empty(&self) -> bool {
        self.npx.is_none() && self.uvx.is_none() && self.binary.is_empty()
    }

    pub fn binary_for_current_platform(&self) -> Option<&BinaryBuild> {
        self.binary.get(&PlatformTarget::current()?)
    }

    pub fn installable_on_current_platform(&self) -> bool {
        self.npx.is_some() || self.uvx.is_some() || self.binary_for_current_platform().is_some()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryAgent {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub website: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    pub license: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub distribution: Distribution,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedEntry {
    pub index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub reason: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryIndex {
    pub version: String,
    pub agents: Vec<RegistryAgent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<SkippedEntry>,
}

#[derive(Deserialize)]
struct RawIndex {
    #[serde(default)]
    version: Option<String>,
    agents: Vec<Value>,
}

#[derive(Deserialize)]
struct IndexSizeProbe {
    #[serde(rename = "agents")]
    _agents: CappedAgentSequence,
}

struct CappedAgentSequence;

impl<'de> Deserialize<'de> for CappedAgentSequence {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct CappedAgentVisitor;

        impl<'de> Visitor<'de> for CappedAgentVisitor {
            type Value = CappedAgentSequence;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(
                    formatter,
                    "at most {MAX_REGISTRY_AGENTS} ACP registry agents"
                )
            }

            fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                let mut count = 0;
                while sequence.next_element::<IgnoredAny>()?.is_some() {
                    count += 1;
                    if count > MAX_REGISTRY_AGENTS {
                        return Err(serde::de::Error::custom(format!(
                            "ACP registry contains more than {MAX_REGISTRY_AGENTS} agents"
                        )));
                    }
                }
                Ok(CappedAgentSequence)
            }
        }

        deserializer.deserialize_seq(CappedAgentVisitor)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAgent {
    id: String,
    name: String,
    version: String,
    description: String,
    repository: Option<String>,
    website: Option<String>,
    #[serde(default)]
    authors: Vec<String>,
    license: String,
    icon: Option<String>,
    distribution: BTreeMap<String, Value>,
}

pub fn parse_index(raw: &str) -> Result<RegistryIndex, BridgeError> {
    let _probe: IndexSizeProbe = serde_json::from_str(raw).map_err(|error| {
        BridgeError::Invalid(format!("ACP registry index is not valid: {error}"))
    })?;

    let parsed: RawIndex = serde_json::from_str(raw).map_err(|error| {
        BridgeError::Invalid(format!("ACP registry index is not valid: {error}"))
    })?;

    let mut agents = Vec::with_capacity(parsed.agents.len());
    let mut skipped = Vec::new();
    let mut seen_ids = BTreeSet::new();

    for (index, entry) in parsed.agents.into_iter().enumerate() {
        let declared_id = entry.get("id").and_then(Value::as_str).map(str::to_owned);

        let raw_agent: RawAgent = match serde_json::from_value(entry) {
            Ok(agent) => agent,
            Err(error) => {
                skipped.push(SkippedEntry {
                    index,
                    id: declared_id,
                    reason: error.to_string(),
                });
                continue;
            }
        };

        if let Some(field) = empty_required_agent_field(&raw_agent) {
            skipped.push(SkippedEntry {
                index,
                id: declared_id,
                reason: format!("{field} must not be empty"),
            });
            continue;
        }

        let distribution = parse_distribution(&raw_agent.distribution);
        if distribution.is_empty() {
            skipped.push(SkippedEntry {
                index,
                id: Some(raw_agent.id),
                reason: format!(
                    "no install method Bridge understands (offered: {})",
                    describe_keys(&raw_agent.distribution)
                ),
            });
            continue;
        }

        if !seen_ids.insert(raw_agent.id.clone()) {
            skipped.push(SkippedEntry {
                index,
                id: Some(raw_agent.id),
                reason: "duplicate agent id".into(),
            });
            continue;
        }

        agents.push(RegistryAgent {
            id: raw_agent.id,
            name: raw_agent.name,
            version: raw_agent.version,
            description: raw_agent.description,
            repository: raw_agent.repository,
            website: raw_agent.website,
            authors: raw_agent.authors,
            license: raw_agent.license,
            icon: raw_agent.icon,
            distribution,
        });
    }

    Ok(RegistryIndex {
        version: parsed.version.unwrap_or_else(|| "unknown".into()),
        agents,
        skipped,
    })
}

fn empty_required_agent_field(agent: &RawAgent) -> Option<&'static str> {
    [
        ("id", agent.id.as_str()),
        ("name", agent.name.as_str()),
        ("version", agent.version.as_str()),
        ("description", agent.description.as_str()),
        ("license", agent.license.as_str()),
    ]
    .into_iter()
    .find_map(|(field, value)| value.trim().is_empty().then_some(field))
}

fn parse_distribution(raw: &BTreeMap<String, Value>) -> Distribution {
    let package = |key: &str| {
        raw.get(key)
            .and_then(|value| serde_json::from_value::<PackageDistribution>(value.clone()).ok())
            .filter(|distribution| !distribution.package.trim().is_empty())
    };

    let binary = raw
        .get("binary")
        .and_then(Value::as_object)
        .map(|builds| {
            builds
                .iter()
                .filter_map(|(key, value)| {
                    let target = PlatformTarget::from_key(key)?;
                    let build = serde_json::from_value::<BinaryBuild>(value.clone()).ok()?;
                    if build.archive.trim().is_empty() || build.cmd.trim().is_empty() {
                        return None;
                    }
                    Some((target, build))
                })
                .collect()
        })
        .unwrap_or_default();

    Distribution {
        npx: package("npx"),
        uvx: package("uvx"),
        binary,
    }
}

fn describe_keys(raw: &BTreeMap<String, Value>) -> String {
    if raw.is_empty() {
        return "none".into();
    }
    raw.keys()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ")
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedCatalog {
    pub fetched_at: String,
    pub source_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    pub document: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub index: RegistryIndex,
    pub fetched_at: String,
    pub stale: bool,
}

impl CachedCatalog {
    pub fn to_catalog(&self, stale: bool) -> Result<Catalog, BridgeError> {
        Ok(Catalog {
            index: parse_index(&self.document)?,
            fetched_at: self.fetched_at.clone(),
            stale,
        })
    }
}

pub fn cache_path(data_dir: &Path) -> PathBuf {
    data_dir.join("acp-registry").join("index.json")
}

pub fn read_cache(path: &Path) -> Option<CachedCatalog> {
    let mut raw = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_CACHE_FILE_BYTES + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() as u64 > MAX_CACHE_FILE_BYTES {
        return None;
    }
    let raw = String::from_utf8(raw).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn write_cache(path: &Path, cached: &CachedCatalog) -> Result<(), BridgeError> {
    write_cache_with(path, cached, |temp, destination| {
        temp.persist(destination)
            .map(|_| ())
            .map_err(|error| error.error)
    })
}

fn write_cache_with<F>(path: &Path, cached: &CachedCatalog, persist: F) -> Result<(), BridgeError>
where
    F: FnOnce(tempfile::NamedTempFile, &Path) -> std::io::Result<()>,
{
    let parent = path.parent().ok_or_else(|| {
        BridgeError::Invalid(format!(
            "registry cache path has no parent: {}",
            path.display()
        ))
    })?;
    fs::create_dir_all(parent)?;

    let encoded = serde_json::to_string(cached)
        .map_err(|error| BridgeError::Invalid(format!("cannot encode registry cache: {error}")))?;

    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(encoded.as_bytes())?;
    temp.as_file().sync_all()?;
    persist(temp, path)?;
    Ok(())
}

const FETCH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "detail")]
pub enum RefreshOutcome {
    Fetched,
    NotModified,
    FetchedUncached(String),
    Offline(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refresh {
    pub catalog: Catalog,
    pub outcome: RefreshOutcome,
}

pub fn refresh(data_dir: &Path) -> Result<Refresh, BridgeError> {
    refresh_from(REGISTRY_INDEX_URL, &cache_path(data_dir))
}

pub fn refresh_from(url: &str, cache: &Path) -> Result<Refresh, BridgeError> {
    let _refresh_guard = REFRESH_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    refresh_from_with_writer(url, cache, write_cache)
}

fn refresh_from_with_writer<F>(url: &str, cache: &Path, write: F) -> Result<Refresh, BridgeError>
where
    F: FnOnce(&Path, &CachedCatalog) -> Result<(), BridgeError>,
{
    let cached = read_cache(cache)
        .filter(|entry| entry.source_url == url)
        .and_then(|entry| {
            let catalog = entry.to_catalog(false).ok()?;
            Some((entry, catalog))
        });

    let fallback = |reason: String| match &cached {
        Some((_, catalog)) => {
            let mut catalog = catalog.clone();
            catalog.stale = true;
            Ok(Refresh {
                catalog,
                outcome: RefreshOutcome::Offline(reason),
            })
        }
        None => Err(BridgeError::Invalid(format!(
            "cannot load the ACP registry catalog and no cached copy exists: {reason}"
        ))),
    };

    let client = match reqwest::blocking::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .build()
    {
        Ok(client) => client,
        Err(error) => return fallback(error.to_string()),
    };

    let mut request = client.get(url);
    if let Some(etag) = cached.as_ref().and_then(|(entry, _)| entry.etag.as_deref()) {
        request = request.header(reqwest::header::IF_NONE_MATCH, etag);
    }

    let response = match request.send() {
        Ok(response) => response,
        Err(error) => return fallback(error.to_string()),
    };

    if response.status() == reqwest::StatusCode::NOT_MODIFIED {
        return match &cached {
            Some((_, catalog)) => Ok(Refresh {
                catalog: catalog.clone(),
                outcome: RefreshOutcome::NotModified,
            }),
            None => fallback("upstream sent 304 with no cached copy to reuse".into()),
        };
    }

    if !response.status().is_success() {
        return fallback(format!("upstream returned {}", response.status()));
    }

    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    let mut document = Vec::new();
    if let Err(error) = response
        .take(MAX_REGISTRY_DOCUMENT_BYTES + 1)
        .read_to_end(&mut document)
    {
        return fallback(error.to_string());
    }
    if document.len() as u64 > MAX_REGISTRY_DOCUMENT_BYTES {
        return fallback(format!(
            "upstream registry exceeds the {} byte limit",
            MAX_REGISTRY_DOCUMENT_BYTES
        ));
    }
    let document = match String::from_utf8(document) {
        Ok(document) => document,
        Err(error) => return fallback(format!("upstream registry is not UTF-8: {error}")),
    };

    let index = match parse_index(&document) {
        Ok(index) => index,
        Err(error) => return fallback(error.to_string()),
    };
    if index.agents.is_empty() {
        return fallback("upstream registry contains no usable agent entries".into());
    }

    let fetched_at = chrono::Utc::now().to_rfc3339();
    let entry = CachedCatalog {
        fetched_at: fetched_at.clone(),
        source_url: url.to_owned(),
        etag,
        document,
    };
    let write_error = write(cache, &entry).err();

    Ok(Refresh {
        catalog: Catalog {
            index,
            fetched_at,
            stale: false,
        },
        outcome: match write_error {
            Some(error) => RefreshOutcome::FetchedUncached(error.to_string()),
            None => RefreshOutcome::Fetched,
        },
    })
}

pub const BUILT_IN_ALIASES: &[(&str, &str)] = &[
    ("claude-acp", "claude"),
    ("codex-acp", "codex"),
    ("cursor", "cursor"),
    ("grok-build", "grok"),
    ("opencode", "opencode"),
    ("opencode-v2", "opencode"),
    ("pi-acp", "pi"),
];

pub fn builtin_alias(registry_id: &str) -> Option<&'static str> {
    BUILT_IN_ALIASES
        .iter()
        .find(|(id, _)| *id == registry_id)
        .map(|(_, harness)| *harness)
}

pub fn is_safe_agent_id(id: &str) -> bool {
    bridge_protocol::messages::HarnessId::parse(id).is_ok()
}

pub const ICON_ORIGIN: &str = "https://cdn.agentclientprotocol.com/registry/v1/";

pub const MAX_ICON_BYTES: usize = 128 * 1024;

const ICON_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

pub fn official_icon_url(agent: &RegistryAgent) -> Option<String> {
    if !is_safe_agent_id(&agent.id) {
        return None;
    }
    if let Some(icon) = agent.icon.as_deref() {
        let trimmed = icon.trim();
        if trimmed.starts_with(ICON_ORIGIN)
            && !trimmed.contains('@')
            && !trimmed.contains("..")
            && !trimmed.contains('#')
            && !trimmed.contains('?')
        {
            return Some(trimmed.to_owned());
        }
    }
    Some(format!("{ICON_ORIGIN}latest/{}.svg", agent.id))
}

pub fn validate_icon(bytes: &[u8]) -> Result<String, BridgeError> {
    if bytes.len() > MAX_ICON_BYTES {
        return Err(BridgeError::Invalid(format!(
            "icon exceeds the {MAX_ICON_BYTES} byte limit"
        )));
    }
    let text = std::str::from_utf8(bytes)
        .map_err(|_| BridgeError::Invalid("icon is not UTF-8 text".into()))?;
    let lower = text.trim_start_matches('\u{feff}').trim_start().to_ascii_lowercase();
    let opens_as_svg = lower.starts_with("<svg")
        || ((lower.starts_with("<?xml") || lower.starts_with("<!--") || lower.starts_with("<!doctype svg"))
            && lower.contains("<svg"));
    if !opens_as_svg || !lower.contains("</svg>") {
        return Err(BridgeError::Invalid("icon is not an SVG document".into()));
    }
    Ok(text.to_owned())
}

pub fn icon_data_url(svg: &str) -> String {
    use base64::Engine;
    format!(
        "data:image/svg+xml;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(svg.as_bytes())
    )
}

fn icon_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("acp-registry").join("icons")
}

fn icon_path(data_dir: &Path, id: &str, version: &str) -> Option<PathBuf> {
    if !is_safe_agent_id(id) {
        return None;
    }
    let version: String = version
        .chars()
        .map(|character| if character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | '+') { character } else { '_' })
        .take(64)
        .collect();
    Some(icon_dir(data_dir).join(format!("{id}@{version}.svg")))
}

pub fn cached_icon(data_dir: &Path, id: &str, version: &str) -> Option<String> {
    let exact = icon_path(data_dir, id, version)?;
    let read = |path: &Path| icon_data_url_at(path);
    if let Some(found) = read(&exact) {
        return Some(found);
    }
    let prefix = format!("{id}@");
    let mut others: Vec<PathBuf> = fs::read_dir(icon_dir(data_dir))
        .ok()?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".svg"))
        })
        .collect();
    others.sort();
    others.iter().rev().find_map(|path| read(path))
}

type IconMemo = std::collections::HashMap<PathBuf, (u64, Option<std::time::SystemTime>, String)>;
static ICON_MEMO: std::sync::Mutex<Option<IconMemo>> = std::sync::Mutex::new(None);

fn evict_icon_memo(path: &Path) {
    if let Some(memo) = ICON_MEMO
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_mut()
    {
        memo.remove(path);
    }
}

fn icon_data_url_at(path: &Path) -> Option<String> {
    let Ok(metadata) = fs::metadata(path) else {
        evict_icon_memo(path);
        return None;
    };
    let stamp = (metadata.len(), metadata.modified().ok());
    if let Some((_, _, url)) = ICON_MEMO
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .as_ref()
        .and_then(|memo| memo.get(path))
        .filter(|(len, modified, _)| (*len, *modified) == stamp)
    {
        return Some(url.clone());
    }
    let Ok(bytes) = fs::read(path) else {
        evict_icon_memo(path);
        return None;
    };
    let Ok(svg) = validate_icon(&bytes) else {
        evict_icon_memo(path);
        return None;
    };
    let url = icon_data_url(&svg);
    ICON_MEMO
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get_or_insert_with(std::collections::HashMap::new)
        .insert(path.to_path_buf(), (stamp.0, stamp.1, url.clone()));
    Some(url)
}

const ICON_FAILURES_BEFORE_GIVING_UP: usize = 4;

pub fn fetch_missing_icons(data_dir: &Path, agents: &[RegistryAgent]) -> usize {
    let Ok(client) = reqwest::blocking::Client::builder()
        .timeout(ICON_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return 0;
    };
    let mut fetched = 0;
    let mut failures = 0;
    for agent in agents {
        let (Some(path), Some(url)) = (icon_path(data_dir, &agent.id, &agent.version), official_icon_url(agent)) else {
            continue;
        };
        if path.exists() {
            continue;
        }
        if fetch_icon_to(&client, &url, &path).is_ok() {
            fetched += 1;
            failures = 0;
            prune_other_icon_versions(data_dir, &agent.id, &path);
        } else {
            failures += 1;
            if failures >= ICON_FAILURES_BEFORE_GIVING_UP {
                break;
            }
        }
    }
    fetched
}

fn fetch_icon_to(client: &reqwest::blocking::Client, url: &str, path: &Path) -> Result<(), BridgeError> {
    let response = client
        .get(url)
        .send()
        .map_err(|error| BridgeError::Invalid(error.to_string()))?;
    if !response.status().is_success() {
        return Err(BridgeError::Invalid(format!("icon request returned {}", response.status())));
    }
    let mut bytes = Vec::new();
    response
        .take(MAX_ICON_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    let svg = validate_icon(&bytes)?;
    let parent = path
        .parent()
        .ok_or_else(|| BridgeError::Invalid("icon path has no parent".into()))?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(svg.as_bytes())?;
    temp.persist(path).map_err(|error| BridgeError::Io(error.error))?;
    Ok(())
}

fn prune_other_icon_versions(data_dir: &Path, id: &str, keep: &Path) {
    let prefix = format!("{id}@");
    let Ok(entries) = fs::read_dir(icon_dir(data_dir)) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let ours = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(&prefix) && name.ends_with(".svg"));
        if ours && path != keep {
            drop(fs::remove_file(&path));
            evict_icon_memo(&path);
        }
    }
}

pub fn cached_catalog(data_dir: &Path) -> Option<Catalog> {
    read_cache(&cache_path(data_dir))
        .filter(|entry| entry.source_url == REGISTRY_INDEX_URL)
        .and_then(|entry| entry.to_catalog(false).ok())
}

#[cfg(test)]
mod tests {
    #[test]
    fn builtin_alias_maps_registry_ids_to_bridge_harnesses() {
        assert_eq!(super::builtin_alias("claude-acp"), Some("claude"));
        assert_eq!(super::builtin_alias("codex-acp"), Some("codex"));
        assert_eq!(super::builtin_alias("grok-build"), Some("grok"));
        assert_eq!(super::builtin_alias("opencode-v2"), Some("opencode"));
        assert_eq!(super::builtin_alias("pi-acp"), Some("pi"));
        assert_eq!(super::builtin_alias("cursor"), Some("cursor"));
        assert_eq!(super::builtin_alias("gemini"), None);
        assert_eq!(super::builtin_alias("antigravity-acp"), None);
        for (_, harness) in super::BUILT_IN_ALIASES {
            assert!(crate::agent_config::VALID_HARNESS_IDS.contains(harness), "{harness} is not a Bridge harness");
        }
    }

    #[test]
    fn icon_url_must_be_the_official_cdn() {
        let mut agent = super::parse_index(include_str!("../../../testing/fixtures/acp-registry-v1.json"))
            .unwrap()
            .agents
            .remove(0);
        agent.icon = Some(format!("{}latest/{}.svg", super::ICON_ORIGIN, agent.id));
        assert_eq!(super::official_icon_url(&agent), agent.icon.clone());
        for foreign in [
            "https://evil.example/icon.svg",
            "http://cdn.agentclientprotocol.com/registry/v1/latest/x.svg",
            "https://cdn.agentclientprotocol.com.evil.example/registry/v1/x.svg",
            "https://cdn.agentclientprotocol.com/registry/v1/../../x.svg",
            "https://cdn.agentclientprotocol.com/registry/v1/latest/x.svg?redirect=1",
        ] {
            agent.icon = Some(foreign.into());
            assert_eq!(
                super::official_icon_url(&agent),
                Some(format!("{}latest/{}.svg", super::ICON_ORIGIN, agent.id)),
                "{foreign} must not be fetched"
            );
        }
        agent.id = "../escape".into();
        assert_eq!(super::official_icon_url(&agent), None);
    }

    #[test]
    fn icon_body_must_be_bounded_svg() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>"#;
        assert!(super::validate_icon(svg.as_bytes()).is_ok());
        let declared = format!("<?xml version=\"1.0\"?>\n{svg}");
        assert!(super::validate_icon(declared.as_bytes()).is_ok());
        assert!(super::validate_icon(b"<html><body>not an icon</body></html>").is_err());
        assert!(super::validate_icon(b"\xff\xfe\x00").is_err());
        let huge = format!("<svg>{}</svg>", "a".repeat(super::MAX_ICON_BYTES));
        assert!(super::validate_icon(huge.as_bytes()).is_err());
        let url = super::icon_data_url(svg);
        assert!(url.starts_with("data:image/svg+xml;base64,"));
    }

    #[test]
    fn cached_icon_falls_back_to_an_earlier_version() {
        let directory = tempfile::tempdir().unwrap();
        let svg = "<svg></svg>";
        let path = super::icon_path(directory.path(), "gemini", "1.0.0").unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, svg).unwrap();
        assert_eq!(super::cached_icon(directory.path(), "gemini", "1.0.0"), Some(super::icon_data_url(svg)));
        assert_eq!(super::cached_icon(directory.path(), "gemini", "2.0.0"), Some(super::icon_data_url(svg)));
        assert_eq!(super::cached_icon(directory.path(), "amp-acp", "1.0.0"), None);
        assert_eq!(super::icon_path(directory.path(), "../x", "1"), None);
    }

    #[test]
    fn pruning_old_icons_evicts_them_from_the_memo() {
        let directory = tempfile::tempdir().unwrap();
        let old = super::icon_path(directory.path(), "goose", "1.0.0").unwrap();
        let current = super::icon_path(directory.path(), "goose", "2.0.0").unwrap();
        std::fs::create_dir_all(old.parent().unwrap()).unwrap();
        std::fs::write(&old, "<svg><path d=\"M0 0\"/></svg>").unwrap();
        std::fs::write(&current, "<svg><circle r=\"4\"/></svg>").unwrap();

        assert!(super::cached_icon(directory.path(), "goose", "1.0.0").is_some());
        assert!(super::cached_icon(directory.path(), "goose", "2.0.0").is_some());

        let memo_contains = |path: &Path| {
            super::ICON_MEMO
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .as_ref()
                .is_some_and(|memo| memo.contains_key(path))
        };
        assert!(memo_contains(&old));
        assert!(memo_contains(&current));

        super::prune_other_icon_versions(directory.path(), "goose", &current);
        assert!(!old.exists());
        assert!(!memo_contains(&old));
        assert!(memo_contains(&current));

        let corrupt = super::icon_path(directory.path(), "goose", "3.0.0").unwrap();
        std::fs::write(&corrupt, "<svg><rect/></svg>").unwrap();
        assert!(super::icon_data_url_at(&corrupt).is_some());
        assert!(memo_contains(&corrupt));
        std::fs::write(&corrupt, "not an svg document at all").unwrap();
        assert_eq!(super::icon_data_url_at(&corrupt), None);
        assert!(!memo_contains(&corrupt));
        std::fs::remove_file(&corrupt).unwrap();

        std::fs::remove_file(&current).unwrap();
        assert_eq!(super::cached_icon(directory.path(), "goose", "2.0.0"), None);
        assert!(!memo_contains(&current));
    }

    use super::*;

    const FIXTURE: &str = include_str!("../../../testing/fixtures/acp-registry-v1.json");
    const EXPECTED_AGENT_COUNT: usize = 38;

    fn index() -> RegistryIndex {
        parse_index(FIXTURE).expect("fixture parses")
    }

    fn agent(id: &str) -> RegistryAgent {
        index()
            .agents
            .into_iter()
            .find(|agent| agent.id == id)
            .unwrap_or_else(|| panic!("fixture has no agent {id}"))
    }

    #[test]
    fn parses_the_live_index_fixture() {
        let index = index();
        assert_eq!(index.version, "1.0.0");
        assert_eq!(index.agents.len(), EXPECTED_AGENT_COUNT);
        assert!(
            index.skipped.is_empty(),
            "every upstream entry should parse, skipped: {:?}",
            index.skipped
        );
    }

    #[test]
    fn every_live_registry_id_can_name_a_harness() {
        for agent in &index().agents {
            let id = bridge_protocol::messages::HarnessId::parse(&agent.id)
                .unwrap_or_else(|error| panic!("registry id {:?}: {error}", agent.id));
            let harness = crate::model::Harness::from(id);
            assert_eq!(harness.id(), agent.id, "the id is the agent, unchanged");
            assert_eq!(crate::model::Harness::from_stored(&harness.id()), harness);
        }
    }

    #[test]
    fn a_registry_entry_sharing_a_builtin_name_is_the_same_agent() {
        let index = index();
        let shared: Vec<&str> = index
            .agents
            .iter()
            .map(|agent| agent.id.as_str())
            .filter(|id| bridge_protocol::messages::BUILTIN_HARNESS_IDS.contains(id))
            .collect();
        assert_eq!(
            shared,
            vec!["cursor", "opencode"],
            "the set of registry ids Bridge already has a bespoke adapter for changed"
        );
        for id in shared {
            let harness = crate::model::Harness::from_stored(id);
            assert!(
                !matches!(harness, crate::model::Harness::Agent(_)),
                "{id} resolved to a separate identity instead of the built-in"
            );
            assert_eq!(harness.id(), id);
        }
    }

    #[test]
    fn parses_npx_uvx_and_binary_distributions() {
        let npx = agent("claude-acp").distribution.npx.expect("npx");
        assert!(npx
            .package
            .starts_with("@agentclientprotocol/claude-agent-acp@"));

        let uvx = agent("minion-code").distribution.uvx.expect("uvx");
        assert!(uvx.package.starts_with("minion-code@"));
        assert_eq!(uvx.args, vec!["acp".to_string()], "uvx args must survive");

        let binary = agent("devin").distribution.binary;
        let build = binary
            .get(&PlatformTarget::DarwinAarch64)
            .expect("devin ships a darwin-aarch64 build");
        assert!(build.archive.ends_with(".tar.gz"));
        assert_eq!(build.cmd, "./bin/devin");
        assert_eq!(build.args, vec!["acp".to_string()]);
    }

    #[test]
    fn agent_offering_both_npx_and_binary_keeps_both() {
        for id in ["kilo", "sigit"] {
            let distribution = agent(id).distribution;
            assert!(
                distribution.npx.is_some(),
                "{id} should keep its npx method"
            );
            assert!(
                !distribution.binary.is_empty(),
                "{id} should keep its binary builds"
            );
        }
    }

    #[test]
    fn binary_entry_without_sha256_is_valid() {
        let build = agent("devin")
            .distribution
            .binary
            .remove(&PlatformTarget::DarwinAarch64)
            .expect("build");
        assert!(
            build.sha256.is_none(),
            "devin publishes no hash; requiring one would reject a real agent"
        );
    }

    #[test]
    fn entry_missing_optional_repository_and_website_is_valid() {
        let index = index();
        assert!(
            index.agents.iter().any(|agent| agent.website.is_none()),
            "the fixture should exercise a missing website"
        );
        assert!(
            index.agents.iter().any(|agent| agent.repository.is_none()),
            "the fixture should exercise a missing repository"
        );
    }

    #[test]
    fn npx_entry_with_env_is_valid() {
        let npx = agent("auggie").distribution.npx.expect("npx");
        assert_eq!(
            npx.env
                .get("AUGMENT_DISABLE_AUTO_UPDATE")
                .map(String::as_str),
            Some("1"),
            "env belongs on package distributions, not only on binary builds"
        );
    }

    #[test]
    fn skips_malformed_entry_and_keeps_the_rest() {
        let raw = r#"{
            "version": "1.0.0",
            "agents": [
                {"id":"good-one","name":"Good","version":"1","description":"d",
                 "license":"MIT","distribution":{"npx":{"package":"good@1"}}},
                {"id":"broken","name":"Broken","description":"missing version",
                 "license":"MIT","distribution":{"npx":{"package":"broken@1"}}},
                {"id":"good-two","name":"Good","version":"1","description":"d",
                 "license":"MIT","distribution":{"npx":{"package":"good2@1"}}}
            ]
        }"#;
        let index = parse_index(raw).expect("document is well formed");
        assert_eq!(
            index
                .agents
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            ["good-one", "good-two"]
        );
        assert_eq!(index.skipped.len(), 1);
        assert_eq!(index.skipped[0].id.as_deref(), Some("broken"));
        assert_eq!(index.skipped[0].index, 1);
        assert!(index.skipped[0].reason.contains("version"));
    }

    #[test]
    fn skips_entries_with_empty_required_values() {
        let raw = r#"{
            "version": "1.0.0",
            "agents": [{
                "id":"empty-package","name":"Agent","version":"1",
                "description":"d","license":"MIT",
                "distribution":{"npx":{"package":"  "}}
            }, {
                "id":"","name":"Agent","version":"1","description":"d",
                "license":"MIT","distribution":{"npx":{"package":"agent@1"}}
            }]
        }"#;
        let index = parse_index(raw).expect("document parses");

        assert!(index.agents.is_empty());
        assert_eq!(index.skipped.len(), 2);
        assert!(index.skipped[0].reason.contains("no install method"));
        assert!(index.skipped[1].reason.contains("id must not be empty"));
    }

    #[test]
    fn duplicate_agent_ids_are_skipped() {
        let raw = r#"{
            "version": "1.0.0",
            "agents": [{
                "id":"same","name":"First","version":"1","description":"d",
                "license":"MIT","distribution":{"npx":{"package":"first@1"}}
            }, {
                "id":"same","name":"Second","version":"2","description":"d",
                "license":"MIT","distribution":{"npx":{"package":"second@2"}}
            }]
        }"#;
        let index = parse_index(raw).expect("document parses");

        assert_eq!(index.agents.len(), 1);
        assert_eq!(index.agents[0].name, "First");
        assert_eq!(index.skipped.len(), 1);
        assert_eq!(index.skipped[0].id.as_deref(), Some("same"));
        assert!(index.skipped[0].reason.contains("duplicate"));
    }

    #[test]
    fn skips_unknown_platform_target_without_failing_the_entry() {
        let raw = r#"{
            "version": "1.0.0",
            "agents": [{
                "id":"a","name":"A","version":"1","description":"d","license":"MIT",
                "distribution":{"binary":{
                    "darwin-aarch64":{"archive":"https://e/a.zip","cmd":"./a"},
                    "plan9-riscv":{"archive":"https://e/b.zip","cmd":"./b"}
                }}
            }]
        }"#;
        let index = parse_index(raw).expect("parses");
        assert!(
            index.skipped.is_empty(),
            "one odd platform must not skip the agent"
        );
        let binary = &index.agents[0].distribution.binary;
        assert_eq!(binary.len(), 1);
        assert!(binary.contains_key(&PlatformTarget::DarwinAarch64));
    }

    #[test]
    fn skips_unknown_distribution_type_as_one_entry() {
        let raw = r#"{
            "version": "1.0.0",
            "agents": [{
                "id":"future","name":"Future","version":"1","description":"d",
                "license":"MIT","distribution":{"flatpak":{"ref":"org.example.Future"}}
            }]
        }"#;
        let index = parse_index(raw).expect("parses");
        assert!(index.agents.is_empty());
        assert_eq!(index.skipped.len(), 1);
        assert_eq!(index.skipped[0].id.as_deref(), Some("future"));
        assert!(
            index.skipped[0].reason.contains("flatpak"),
            "the skip reason should name what was offered: {}",
            index.skipped[0].reason
        );
    }

    #[test]
    fn unknown_distribution_key_alongside_a_known_one_keeps_the_known() {
        let raw = r#"{
            "version": "1.0.0",
            "agents": [{
                "id":"mixed","name":"Mixed","version":"1","description":"d","license":"MIT",
                "distribution":{"flatpak":{"ref":"x"},"npx":{"package":"mixed@1"}}
            }]
        }"#;
        let index = parse_index(raw).expect("parses");
        assert!(index.skipped.is_empty());
        assert_eq!(
            index.agents[0]
                .distribution
                .npx
                .as_ref()
                .map(|p| p.package.as_str()),
            Some("mixed@1")
        );
    }

    #[test]
    fn rejects_index_with_no_agents_key() {
        let error = parse_index(r#"{"version":"1.0.0"}"#)
            .expect_err("a document without agents is unusable, not an empty catalog");
        assert!(matches!(error, BridgeError::Invalid(_)));
    }

    #[test]
    fn rejects_an_excessive_agent_count_before_materializing_entries() {
        let agents = vec![serde_json::json!({}); MAX_REGISTRY_AGENTS + 1];
        let raw = serde_json::json!({"version": "1.0.0", "agents": agents}).to_string();

        let error = parse_index(&raw).expect_err("the entry count is bounded");

        assert!(
            error.to_string().contains(&MAX_REGISTRY_AGENTS.to_string()),
            "error should name the limit: {error}"
        );
    }

    #[test]
    fn platform_target_for_current_host_resolves() {
        let current = PlatformTarget::current().expect("test hosts are named by the registry");
        assert_eq!(PlatformTarget::from_key(current.as_key()), Some(current));
    }

    #[test]
    fn binary_build_for_missing_platform_is_none() {
        let distribution = Distribution {
            npx: None,
            uvx: None,
            binary: BTreeMap::new(),
        };
        assert!(distribution.binary_for_current_platform().is_none());
        assert!(!distribution.installable_on_current_platform());
        assert!(distribution.is_empty());
    }

    #[test]
    fn the_parsed_index_survives_a_json_round_trip() {
        let parsed = index();
        let encoded = serde_json::to_string(&parsed).expect("index serializes");
        let decoded: RegistryIndex = serde_json::from_str(&encoded).expect("index deserializes");
        assert_eq!(parsed, decoded);
        assert!(
            encoded.contains("\"darwin-aarch64\""),
            "platform keys must round-trip as their registry spelling"
        );
    }

    fn sample_cache() -> CachedCatalog {
        CachedCatalog {
            fetched_at: "2026-08-09T00:00:00Z".into(),
            source_url: REGISTRY_INDEX_URL.into(),
            etag: Some("\"abc123\"".into()),
            document: FIXTURE.into(),
        }
    }

    #[test]
    fn cache_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        let cached = sample_cache();

        write_cache(&path, &cached).expect("write");
        let read = read_cache(&path).expect("cache is present");

        assert_eq!(read, cached);
        assert_eq!(read.etag.as_deref(), Some("\"abc123\""));
        assert_eq!(
            read.to_catalog(false).unwrap().index.agents.len(),
            EXPECTED_AGENT_COUNT
        );
    }

    #[test]
    fn absent_cache_reads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_cache(&cache_path(dir.path())).is_none());
    }

    #[test]
    fn corrupt_cache_is_discarded_not_fatal() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        for garbage in ["", "{", "not json at all", r#"{"fetchedAt":"x"}"#] {
            fs::write(&path, garbage).unwrap();
            assert!(
                read_cache(&path).is_none(),
                "a cache Bridge cannot decode must read as absent, not panic: {garbage:?}"
            );
        }
    }

    #[test]
    fn oversized_cache_is_discarded_without_being_fully_buffered() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let file = fs::File::create(&path).unwrap();
        file.set_len(MAX_CACHE_FILE_BYTES + 1).unwrap();

        assert!(read_cache(&path).is_none());
    }

    #[test]
    fn a_cached_document_that_no_longer_parses_surfaces_as_an_error() {
        let cached = CachedCatalog {
            document: r#"{"version":"1.0.0"}"#.into(),
            ..sample_cache()
        };
        assert!(matches!(
            cached.to_catalog(true),
            Err(BridgeError::Invalid(_))
        ));
    }

    #[test]
    fn successful_write_leaves_no_temp_artifact() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        write_cache(&path, &sample_cache()).expect("write");

        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains("tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file survived: {leftovers:?}");
    }

    #[test]
    fn a_failed_replacement_leaves_the_previous_cache_intact() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        let original = sample_cache();
        write_cache(&path, &original).expect("first write");

        let mut replacement = sample_cache();
        replacement.fetched_at = "2026-08-09T01:00:00Z".into();
        let result = write_cache_with(&path, &replacement, |_temp, _destination| {
            Err(std::io::Error::other("injected replacement failure"))
        });
        assert!(result.is_err());

        let survivor = read_cache(&path).expect("the good cache is untouched");
        assert_eq!(survivor, original);
        let leftovers: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name != "index.json")
            .collect();
        assert!(leftovers.is_empty(), "temp file survived: {leftovers:?}");
    }

    #[test]
    fn concurrent_writers_leave_one_complete_cache() {
        use std::sync::{Arc, Barrier};

        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(dir.path());
        let barrier = Arc::new(Barrier::new(2));
        let mut first = sample_cache();
        first.fetched_at = "2026-08-09T01:00:00Z".into();
        let mut second = sample_cache();
        second.fetched_at = "2026-08-09T02:00:00Z".into();

        let handles: Vec<_> = [first.clone(), second.clone()]
            .into_iter()
            .map(|cached| {
                let path = path.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    write_cache(&path, &cached)
                })
            })
            .collect();

        for handle in handles {
            handle.join().expect("writer panicked").expect("write");
        }
        let written = read_cache(&path).expect("one complete cache remains");
        assert!(written == first || written == second);
    }

    #[test]
    fn stale_is_carried_on_the_catalog_not_inferred_by_the_caller() {
        let cached = sample_cache();
        assert!(!cached.to_catalog(false).unwrap().stale);
        let stale = cached.to_catalog(true).unwrap();
        assert!(stale.stale);
        assert_eq!(stale.fetched_at, "2026-08-09T00:00:00Z");
        assert_eq!(
            stale.index.agents.len(),
            EXPECTED_AGENT_COUNT,
            "stale still means usable"
        );
    }

    enum Canned {
        Ok { body: String, etag: Option<String> },
        NotModified,
        Status(u16),
    }

    fn spawn_upstream(
        script: Vec<Canned>,
    ) -> (
        String,
        std::sync::Arc<std::sync::Mutex<Vec<Option<String>>>>,
    ) {
        use std::sync::{Arc, Mutex};

        let server = tiny_http::Server::http("127.0.0.1:0").expect("bind");
        let port = server.server_addr().to_ip().expect("ip").port();
        let seen: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&seen);

        std::thread::spawn(move || {
            for canned in script {
                let Ok(request) = server.recv() else { return };
                let if_none_match = request
                    .headers()
                    .iter()
                    .find(|header| header.field.equiv("If-None-Match"))
                    .map(|header| header.value.as_str().to_owned());
                recorded.lock().unwrap().push(if_none_match);

                let _ = match canned {
                    Canned::Ok { body, etag } => {
                        let mut response = tiny_http::Response::from_string(body);
                        if let Some(etag) = etag {
                            response = response.with_header(
                                tiny_http::Header::from_bytes(&b"ETag"[..], etag.as_bytes())
                                    .expect("etag header"),
                            );
                        }
                        request.respond(response.with_status_code(200))
                    }
                    Canned::NotModified => request.respond(tiny_http::Response::empty(304)),
                    Canned::Status(code) => request.respond(tiny_http::Response::empty(code)),
                };
            }
        });

        (format!("http://127.0.0.1:{port}/registry.json"), seen)
    }

    #[test]
    fn refresh_populates_an_empty_cache_dir() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![Canned::Ok {
            body: FIXTURE.into(),
            etag: Some("\"v1\"".into()),
        }]);

        let refreshed = refresh_from(&url, &cache).expect("first refresh");

        assert_eq!(refreshed.outcome, RefreshOutcome::Fetched);
        assert!(!refreshed.catalog.stale);
        assert_eq!(refreshed.catalog.index.agents.len(), EXPECTED_AGENT_COUNT);

        let written = read_cache(&cache).expect("cache written");
        assert_eq!(written.etag.as_deref(), Some("\"v1\""));
        assert_eq!(written.source_url, url);
    }

    #[test]
    fn second_refresh_sends_if_none_match_and_a_304_reuses_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, seen) = spawn_upstream(vec![
            Canned::Ok {
                body: FIXTURE.into(),
                etag: Some("\"v1\"".into()),
            },
            Canned::NotModified,
        ]);

        refresh_from(&url, &cache).expect("first refresh");
        let before = fs::read(&cache).unwrap();

        let second = refresh_from(&url, &cache).expect("second refresh");

        assert_eq!(second.outcome, RefreshOutcome::NotModified);
        assert!(!second.catalog.stale, "304 confirms the copy is current");
        assert_eq!(second.catalog.index.agents.len(), EXPECTED_AGENT_COUNT);
        assert_eq!(
            fs::read(&cache).unwrap(),
            before,
            "a 304 must not rewrite the cache"
        );

        let requests = seen.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0], None, "nothing to revalidate on a cold cache");
        assert_eq!(
            requests[1].as_deref(),
            Some("\"v1\""),
            "the stored ETag must be replayed as If-None-Match"
        );
    }

    #[test]
    fn stale_cache_is_served_when_the_fetch_fails() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![Canned::Ok {
            body: FIXTURE.into(),
            etag: None,
        }]);
        refresh_from(&url, &cache).expect("seed the cache");

        let offline = refresh_from(&url, &cache).expect("a cached catalog is still usable");

        assert!(matches!(offline.outcome, RefreshOutcome::Offline(_)));
        assert!(
            offline.catalog.stale,
            "the caller must be able to say it is old"
        );
        assert_eq!(offline.catalog.index.agents.len(), EXPECTED_AGENT_COUNT);
    }

    #[test]
    fn fetch_failure_without_cache_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let error = refresh_from("http://127.0.0.1:1/registry.json", &cache_path(dir.path()))
            .expect_err("no catalog and no cache is a genuine failure");
        assert!(matches!(error, BridgeError::Invalid(_)));
    }

    #[test]
    fn an_upstream_error_status_falls_back_instead_of_caching_it() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![
            Canned::Ok {
                body: FIXTURE.into(),
                etag: None,
            },
            Canned::Status(503),
        ]);
        refresh_from(&url, &cache).expect("seed");

        let degraded = refresh_from(&url, &cache).expect("still serves the cache");
        match degraded.outcome {
            RefreshOutcome::Offline(reason) => assert!(reason.contains("503"), "reason: {reason}"),
            other => panic!("expected Offline, got {other:?}"),
        }
        assert_eq!(read_cache(&cache).unwrap().document, FIXTURE);
    }

    #[test]
    fn an_unparseable_response_does_not_overwrite_a_good_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![
            Canned::Ok {
                body: FIXTURE.into(),
                etag: None,
            },
            Canned::Ok {
                body: "{\"version\":\"2.0.0\"}".into(),
                etag: Some("\"v2\"".into()),
            },
        ]);
        refresh_from(&url, &cache).expect("seed");

        let degraded = refresh_from(&url, &cache).expect("falls back rather than failing");

        assert!(matches!(degraded.outcome, RefreshOutcome::Offline(_)));
        assert_eq!(
            degraded.catalog.index.agents.len(),
            EXPECTED_AGENT_COUNT,
            "a bad upstream publish must not cost the user their last-good catalog"
        );
        assert_eq!(read_cache(&cache).unwrap().document, FIXTURE);
    }

    #[test]
    fn a_cache_recorded_against_a_different_url_is_not_reused() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        write_cache(
            &cache,
            &CachedCatalog {
                source_url: "https://example.invalid/other-registry.json".into(),
                etag: Some("\"foreign\"".into()),
                ..sample_cache()
            },
        )
        .unwrap();

        let (url, seen) = spawn_upstream(vec![Canned::Ok {
            body: FIXTURE.into(),
            etag: Some("\"v1\"".into()),
        }]);
        let refreshed = refresh_from(&url, &cache).expect("refresh");

        assert_eq!(refreshed.outcome, RefreshOutcome::Fetched);
        assert_eq!(
            seen.lock().unwrap()[0],
            None,
            "a foreign cache's ETag must not be replayed as If-None-Match"
        );
        assert_eq!(read_cache(&cache).unwrap().source_url, url);
    }

    #[test]
    fn invalid_cached_document_is_not_revalidated() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, seen) = spawn_upstream(vec![Canned::Ok {
            body: FIXTURE.into(),
            etag: Some("\"fresh\"".into()),
        }]);
        write_cache(
            &cache,
            &CachedCatalog {
                source_url: url.clone(),
                etag: Some("\"invalid-cache\"".into()),
                document: r#"{"version":"1.0.0"}"#.into(),
                ..sample_cache()
            },
        )
        .unwrap();

        let refreshed = refresh_from(&url, &cache).expect("fetches without revalidating");

        assert_eq!(refreshed.outcome, RefreshOutcome::Fetched);
        assert_eq!(seen.lock().unwrap()[0], None);
        assert_eq!(
            read_cache(&cache).unwrap().etag.as_deref(),
            Some("\"fresh\"")
        );
    }

    #[test]
    fn oversized_response_falls_back_without_overwriting_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![
            Canned::Ok {
                body: FIXTURE.into(),
                etag: None,
            },
            Canned::Ok {
                body: "x".repeat(MAX_REGISTRY_DOCUMENT_BYTES as usize + 1),
                etag: Some("\"oversized\"".into()),
            },
        ]);
        refresh_from(&url, &cache).expect("seed");

        let degraded = refresh_from(&url, &cache).expect("falls back");

        assert!(matches!(degraded.outcome, RefreshOutcome::Offline(_)));
        assert_eq!(degraded.catalog.index.agents.len(), EXPECTED_AGENT_COUNT);
        assert_eq!(read_cache(&cache).unwrap().document, FIXTURE);
    }

    #[test]
    fn response_with_no_usable_agents_does_not_replace_a_good_cache() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![
            Canned::Ok {
                body: FIXTURE.into(),
                etag: None,
            },
            Canned::Ok {
                body: r#"{"version":"2.0.0","agents":[{
                    "id":"","name":"","version":"","description":"",
                    "license":"","distribution":{"npx":{"package":""}}
                }]}"#
                    .into(),
                etag: Some("\"empty\"".into()),
            },
        ]);
        refresh_from(&url, &cache).expect("seed");

        let degraded = refresh_from(&url, &cache).expect("falls back");

        assert!(matches!(degraded.outcome, RefreshOutcome::Offline(_)));
        assert_eq!(degraded.catalog.index.agents.len(), EXPECTED_AGENT_COUNT);
        assert_eq!(read_cache(&cache).unwrap().document, FIXTURE);
    }

    #[test]
    fn cache_write_failure_returns_the_fresh_catalog() {
        let dir = tempfile::tempdir().unwrap();
        let cache = cache_path(dir.path());
        let (url, _) = spawn_upstream(vec![Canned::Ok {
            body: FIXTURE.into(),
            etag: Some("\"v1\"".into()),
        }]);

        let refreshed = refresh_from_with_writer(&url, &cache, |_path, _entry| {
            Err(BridgeError::Io(std::io::Error::other(
                "injected cache write failure",
            )))
        })
        .expect("fresh network data is still usable");

        assert!(!refreshed.catalog.stale);
        assert_eq!(refreshed.catalog.index.agents.len(), EXPECTED_AGENT_COUNT);
        match refreshed.outcome {
            RefreshOutcome::FetchedUncached(reason) => {
                assert!(reason.contains("injected cache write failure"));
            }
            other => panic!("expected FetchedUncached, got {other:?}"),
        }
        assert!(read_cache(&cache).is_none());
    }

    #[test]
    fn a_package_runner_is_installable_anywhere_a_binary_is_not() {
        let package = PackageDistribution {
            package: "x@1".into(),
            args: Vec::new(),
            env: BTreeMap::new(),
        };
        let npx_only = Distribution {
            npx: Some(package),
            uvx: None,
            binary: BTreeMap::new(),
        };
        assert!(npx_only.installable_on_current_platform());

        let other = match PlatformTarget::current() {
            Some(PlatformTarget::DarwinAarch64) => PlatformTarget::WindowsX86_64,
            _ => PlatformTarget::DarwinAarch64,
        };
        let elsewhere = Distribution {
            npx: None,
            uvx: None,
            binary: BTreeMap::from([(
                other,
                BinaryBuild {
                    archive: "https://e/a.zip".into(),
                    sha256: None,
                    cmd: "./a".into(),
                    args: Vec::new(),
                    env: BTreeMap::new(),
                },
            )]),
        };
        assert!(!elsewhere.installable_on_current_platform());
        assert!(!elsewhere.is_empty(), "it exists, it just is not for us");
    }
}
