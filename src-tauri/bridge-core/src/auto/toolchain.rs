//! Autonomous toolchain inventory and post-run diff ledger.
//!
//! At the start and end of every Auto sandbox run, Bridge executes
//! [`INVENTORY_SCRIPT`] inside the VM and diffs the resulting package and
//! executable inventories into a canonical [`ToolchainLedger`]. Flags are
//! strictly informational and never block or fail a run.

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use crate::factory::canonical::{canonical_json, sha256_hex};

/// Packages first published strictly fewer than this many days before the run
/// timestamp carry [`ToolchainFlag::RecentlyPublished`].
pub const RECENTLY_PUBLISHED_WINDOW_DAYS: i64 = 14;

/// Host-supplied POSIX shell script that inventories installed packages and
/// executables on `PATH`. Outputs `SECTION:<kind>` markers followed by
/// tab-separated rows.
pub const INVENTORY_SCRIPT: &str = r#"set +e
printf 'SECTION:dpkg\n'
if command -v dpkg-query >/dev/null 2>&1; then
  dpkg-query -W -f='${Package}\t${Version}\n' 2>/dev/null | LC_ALL=C sort
fi
printf 'SECTION:apk\n'
if command -v apk >/dev/null 2>&1; then
  apk info -v 2>/dev/null | LC_ALL=C sort
fi
printf 'SECTION:pip\n'
if command -v python3 >/dev/null 2>&1 && python3 -m pip --version >/dev/null 2>&1; then
  python3 -m pip list --format=freeze 2>/dev/null | LC_ALL=C sort
elif command -v uv >/dev/null 2>&1; then
  uv pip list --format=freeze 2>/dev/null | LC_ALL=C sort
fi
printf 'SECTION:npm\n'
if command -v npm >/dev/null 2>&1; then
  npm list -g --depth=0 --parseable --long 2>/dev/null | LC_ALL=C sort
fi
printf 'SECTION:cargo\n'
if command -v cargo >/dev/null 2>&1; then
  cargo install --list 2>/dev/null
fi
printf 'SECTION:conda\n'
if command -v conda >/dev/null 2>&1; then
  conda list --export 2>/dev/null | grep -v '^#' | LC_ALL=C sort
fi
printf 'SECTION:path\n'
scan_path="$PATH:${HOME:-/root}/.local/bin"
seen_dirs=":"
IFS=':'
for dir in $scan_path; do
  [ -n "$dir" ] && [ -d "$dir" ] || continue
  case "$seen_dirs" in *":$dir:"*) continue ;; esac
  seen_dirs="$seen_dirs$dir:"
  for bin in "$dir"/*; do
    [ -f "$bin" ] && [ -x "$bin" ] || continue
    name="${bin##*/}"
    if command -v sha256sum >/dev/null 2>&1; then
      sum="$(sha256sum "$bin" 2>/dev/null | awk '{print $1}')"
    elif command -v shasum >/dev/null 2>&1; then
      sum="$(shasum -a 256 "$bin" 2>/dev/null | awk '{print $1}')"
    else
      sum=""
    fi
    printf '%s\t%s\t%s\n' "$name" "$bin" "$sum"
  done
done | LC_ALL=C sort -u
"#;

/// Package manager or executable source represented in the ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PackageManager {
    Dpkg,
    Apk,
    Pip,
    Npm,
    Cargo,
    Conda,
    Path,
}

impl PackageManager {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dpkg => "dpkg",
            Self::Apk => "apk",
            Self::Pip => "pip",
            Self::Npm => "npm",
            Self::Cargo => "cargo",
            Self::Conda => "conda",
            Self::Path => "path",
        }
    }

    pub const fn has_public_registry(self) -> bool {
        matches!(self, Self::Pip | Self::Npm | Self::Cargo)
    }
}

/// Informational-only supply-chain annotations on a [`ToolchainEntry`].
/// Flags never block installation or fail an Auto run.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolchainFlag {
    RecentlyPublished {
        #[serde(rename = "publishedDaysAgo")]
        published_days_ago: u64,
    },
    RegistryUnknown,
    RawUrlInstall {
        url: String,
    },
    PipedShellInstall {
        command: String,
    },
}

/// One newly installed or version-changed package or `PATH` binary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainEntry {
    pub manager: PackageManager,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default)]
    pub flags: Vec<ToolchainFlag>,
}

/// Complete post-run toolchain delta with a deterministic canonical digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainLedger {
    pub entries: Vec<ToolchainEntry>,
    pub digest: String,
}

impl ToolchainLedger {
    /// Builds a ledger with canonically sorted entries and computes its SHA-256 digest.
    pub fn from_entries(mut entries: Vec<ToolchainEntry>) -> Self {
        for entry in &mut entries {
            entry.flags.sort();
            entry.flags.dedup();
        }
        entries.sort_by(|a, b| {
            a.manager
                .cmp(&b.manager)
                .then_with(|| a.name.cmp(&b.name))
                .then_with(|| a.version.cmp(&b.version))
                .then_with(|| a.source.cmp(&b.source))
                .then_with(|| a.sha256.cmp(&b.sha256))
        });
        let value = serde_json::to_value(&entries).unwrap_or(serde_json::Value::Array(Vec::new()));
        let digest = sha256_hex(canonical_json(&value).as_bytes());
        Self { entries, digest }
    }
}

/// Parsed output of [`INVENTORY_SCRIPT`] at a single point in time.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToolchainInventory {
    /// `(manager, name) -> (version, optional source URL)`
    pub packages: BTreeMap<(PackageManager, String), (String, Option<String>)>,
    /// `binary_name -> (full_path, optional sha256)`
    pub path_bins: BTreeMap<String, (String, Option<String>)>,
}

/// Registry publication metadata for informational flagging.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryMetadata {
    /// `false` when the registry returned HTTP 404 for the package name.
    pub known: bool,
    /// When the package or release was first published, if known.
    pub first_published_at: Option<DateTime<Utc>>,
}

/// Optional host-side registry metadata lookup (PyPI, npm, crates.io).
/// Returning `None` indicates offline/error and adds no flag.
pub trait RegistryMetadataLookup: Send + Sync {
    fn lookup(&self, manager: PackageManager, name: &str, version: &str) -> Option<RegistryMetadata>;
}

/// Kind of notable install command observed during a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservedInstallKind {
    RawUrl,
    PipedShell,
}

/// One raw-URL or piped-shell install command extracted from exec history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedInstall {
    pub kind: ObservedInstallKind,
    pub url: Option<String>,
    /// Optional package or output binary name inferred from the command line.
    pub target: Option<String>,
    pub command: String,
}

/// Parses stdout emitted by [`INVENTORY_SCRIPT`]. Unknown or malformed lines
/// are skipped so partial output from minimal images never aborts collection.
pub fn parse_inventory(stdout: &str) -> ToolchainInventory {
    let mut inv = ToolchainInventory::default();
    let mut section: Option<&str> = None;

    for raw in stdout.lines() {
        let line = raw.trim_end_matches('\r');
        if let Some(name) = line.strip_prefix("SECTION:") {
            section = Some(name.trim());
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match section {
            Some("dpkg") => {
                if let Some((name, ver)) = trimmed.split_once('\t') {
                    if !name.is_empty() && !ver.is_empty() {
                        inv.packages.insert((PackageManager::Dpkg, name.to_string()), (ver.to_string(), None));
                    }
                }
            }
            Some("apk") => {
                if let Some((name, ver)) = split_apk_name_version(trimmed) {
                    inv.packages.insert((PackageManager::Apk, name), (ver, None));
                }
            }
            Some("pip") => {
                if let Some((name, ver)) = trimmed.split_once("==") {
                    let name = normalize_pkg_name(name);
                    if !name.is_empty() && !ver.is_empty() {
                        inv.packages.insert((PackageManager::Pip, name), (ver.trim().to_string(), None));
                    }
                } else if let Some((name, rest)) = trimmed.split_once(" @ ") {
                    let name = normalize_pkg_name(name);
                    let src = rest.trim();
                    if !name.is_empty() && !src.is_empty() {
                        inv.packages.insert(
                            (PackageManager::Pip, name),
                            ("direct".to_string(), Some(src.to_string())),
                        );
                    }
                }
            }
            Some("npm") => {
                // `npm list -g --depth=0 --parseable --long` emits:
                // `/usr/local/lib/node_modules/@scope/pkg:@scope/pkg@1.2.3:OVERWRITTEN`
                // Also accept simple `name@version` or `name\tversion` lines.
                if let Some((name, ver)) = parse_npm_line(trimmed) {
                    inv.packages.insert((PackageManager::Npm, name), (ver, None));
                }
            }
            Some("cargo") => {
                // `cargo install --list` emits `ripgrep v14.1.0:` or `foo v0.1.0 (https://...):`
                // Indented lines are binary names inside that crate.
                if !line.starts_with(char::is_whitespace) && trimmed.ends_with(':') {
                    let header = trimmed.trim_end_matches(':');
                    let mut parts = header.splitn(3, ' ');
                    if let (Some(name), Some(ver_raw)) = (parts.next(), parts.next()) {
                        if let Some(ver) = ver_raw.strip_prefix('v') {
                            let source = parts
                                .next()
                                .map(|s| s.trim().trim_start_matches('(').trim_end_matches(')').to_string())
                                .filter(|s| !s.is_empty());
                            inv.packages.insert(
                                (PackageManager::Cargo, name.to_string()),
                                (ver.to_string(), source),
                            );
                        }
                    }
                }
            }
            Some("conda") => {
                // `conda list --export` emits `numpy=1.26.4=py311_0`
                let mut parts = trimmed.split('=');
                if let (Some(name), Some(ver)) = (parts.next(), parts.next()) {
                    if !name.is_empty() && !ver.is_empty() {
                        inv.packages.insert((PackageManager::Conda, name.to_string()), (ver.to_string(), None));
                    }
                }
            }
            Some("path") => {
                let mut parts = trimmed.splitn(3, '\t');
                if let (Some(name), Some(full_path)) = (parts.next(), parts.next()) {
                    let sha = parts.next().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                    if !name.is_empty() && !full_path.is_empty() {
                        inv.path_bins.entry(name.to_string()).or_insert_with(|| (full_path.to_string(), sha));
                    }
                }
            }
            _ => {}
        }
    }

    inv
}

fn normalize_pkg_name(raw: &str) -> String {
    raw.trim().to_ascii_lowercase().replace('_', "-")
}

fn split_apk_name_version(token: &str) -> Option<(String, String)> {
    // apk info -v prints `busybox-1.36.1-r29` or `ca-certificates-bundle-20240226-r0`.
    // Find the first `-` followed by an ASCII digit.
    let bytes = token.as_bytes();
    for i in 1..bytes.len().saturating_sub(1) {
        if bytes[i] == b'-' && bytes[i + 1].is_ascii_digit() {
            return Some((token[..i].to_string(), token[i + 1..].to_string()));
        }
    }
    None
}

fn parse_npm_line(line: &str) -> Option<(String, String)> {
    if let Some((name, ver)) = line.split_once('\t') {
        if !name.is_empty() && !ver.is_empty() {
            return Some((name.to_string(), ver.to_string()));
        }
    }
    let spec = if line.starts_with('/') {
        let parts: Vec<&str> = line.split(':').collect();
        if parts.len() < 2 || parts[1].is_empty() {
            return None;
        }
        parts[1]
    } else {
        line
    };
    let (name, ver) = spec.rsplit_once('@')?;
    if name.is_empty() || ver.is_empty() || name == "undefined" {
        return None;
    }
    Some((name.to_string(), ver.to_string()))
}

/// Scans executed shell commands for raw-URL downloads/installs and piped shell
/// installs (`curl ... | sh`, `wget ... | bash`). Informational only.
pub fn extract_observed_installs(commands: &[String]) -> Vec<ObservedInstall> {
    let mut found = Vec::new();
    for cmd in commands {
        let trimmed = cmd.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        let url = first_http_url(trimmed);

        if is_piped_shell_install(&lower) {
            found.push(ObservedInstall {
                kind: ObservedInstallKind::PipedShell,
                target: url.as_deref().and_then(infer_name_from_url),
                url,
                command: trimmed.to_string(),
            });
            continue;
        }

        if let Some(u) = url {
            let is_direct_pkg = (lower.contains("pip install") || lower.contains("pip3 install") || lower.contains("uv pip install"))
                || (lower.contains("npm install") || lower.contains("npm i "));
            let is_download = lower.contains("curl ") || lower.contains("wget ");
            if is_direct_pkg || is_download {
                let target = infer_output_flag_target(trimmed).or_else(|| infer_name_from_url(&u));
                found.push(ObservedInstall {
                    kind: ObservedInstallKind::RawUrl,
                    url: Some(u),
                    target,
                    command: trimmed.to_string(),
                });
            }
        }
    }
    found
}

fn is_piped_shell_install(lower: &str) -> bool {
    let has_fetcher = lower.contains("curl ") || lower.contains("wget ");
    if !has_fetcher {
        return false;
    }
    let mut segments = lower.split('|');
    let Some(_first) = segments.next() else {
        return false;
    };
    segments.any(|seg| {
        let mut words = seg.split_whitespace();
        let first = words.next().unwrap_or("");
        let shell = if matches!(first, "sudo" | "env") {
            words.next().unwrap_or("")
        } else {
            first
        };
        let base = shell
            .rsplit('/')
            .next()
            .unwrap_or(shell)
            .trim_end_matches(|c: char| matches!(c, ';' | '&' | ')' | '\'' | '"'));
        matches!(base, "sh" | "bash" | "zsh" | "dash" | "ash")
    })
}

fn first_http_url(cmd: &str) -> Option<String> {
    for raw_tok in cmd.split_whitespace() {
        let tok = raw_tok.trim_matches(|c: char| matches!(c, '\'' | '"' | ';' | ')' | '(' | ',' | '`'));
        if tok.starts_with("https://") || tok.starts_with("http://") {
            return Some(tok.to_string());
        }
    }
    None
}

fn infer_output_flag_target(cmd: &str) -> Option<String> {
    let tokens: Vec<&str> = cmd.split_whitespace().collect();
    for pair in tokens.windows(2) {
        if matches!(pair[0], "-o" | "--output" | "-O" | "--output-document") {
            let path = pair[1].trim_matches(|c: char| matches!(c, '\'' | '"' | ';'));
            if let Some(name) = path.rsplit('/').next().filter(|s| !s.is_empty() && *s != "-") {
                return Some(strip_archive_suffix(name));
            }
        }
    }
    None
}

fn infer_name_from_url(url: &str) -> Option<String> {
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let leaf = without_query.rsplit('/').next().filter(|s| !s.is_empty())?;
    let stripped = strip_archive_suffix(leaf);
    (!stripped.is_empty()).then_some(stripped)
}

fn strip_archive_suffix(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for suffix in [".tar.gz", ".tar.xz", ".tar.bz2", ".tar.zst", ".tgz", ".zip", ".whl", ".deb", ".apk", ".sh"] {
        if lower.ends_with(suffix) && name.len() > suffix.len() {
            return name[..name.len() - suffix.len()].to_string();
        }
    }
    name.to_string()
}

fn matches_observed(entry_name: &str, obs: &ObservedInstall) -> bool {
    let needle = entry_name.to_ascii_lowercase();
    if needle.len() < 2 {
        return false;
    }
    if let Some(target) = &obs.target {
        let t = target.to_ascii_lowercase();
        if t == needle || t.starts_with(&format!("{needle}-")) || t.starts_with(&format!("{needle}_")) {
            return true;
        }
    }
    if let Some(url) = &obs.url {
        let u = url.to_ascii_lowercase();
        if u.contains(&format!("/{needle}")) || u.contains(&format!("/{needle}-")) || u.contains(&format!("/{needle}_")) {
            return true;
        }
    }
    false
}

/// Computes the canonical [`ToolchainLedger`] representing packages and `PATH`
/// executables added or changed between `base` and `after`.
///
/// All flags attached to entries are informational only and never fail the run.
pub fn diff_inventories(
    base: &ToolchainInventory,
    after: &ToolchainInventory,
    observed: &[ObservedInstall],
    run_time: DateTime<Utc>,
    registry: Option<&dyn RegistryMetadataLookup>,
) -> ToolchainLedger {
    let mut entries = Vec::new();
    let mut matched_piped: BTreeSet<usize> = BTreeSet::new();

    for ((manager, name), (version, source)) in &after.packages {
        let changed = match base.packages.get(&(*manager, name.clone())) {
            None => true,
            Some((prev_ver, prev_src)) => prev_ver != version || prev_src != source,
        };
        if !changed {
            continue;
        }

        let mut flags = Vec::new();
        let mut resolved_source = source.clone();

        if let Some(src) = source {
            if src.starts_with("http://") || src.starts_with("https://") {
                flags.push(ToolchainFlag::RawUrlInstall { url: src.clone() });
            }
        }

        for (idx, obs) in observed.iter().enumerate() {
            if matches_observed(name, obs) {
                match obs.kind {
                    ObservedInstallKind::RawUrl => {
                        if let Some(url) = &obs.url {
                            resolved_source.get_or_insert_with(|| url.clone());
                            flags.push(ToolchainFlag::RawUrlInstall { url: url.clone() });
                        }
                    }
                    ObservedInstallKind::PipedShell => {
                        matched_piped.insert(idx);
                        if let Some(url) = &obs.url {
                            resolved_source.get_or_insert_with(|| url.clone());
                        }
                        flags.push(ToolchainFlag::PipedShellInstall { command: obs.command.clone() });
                    }
                }
            }
        }

        if manager.has_public_registry() {
            if let Some(lookup) = registry {
                if let Some(meta) = lookup.lookup(*manager, name, version) {
                    apply_registry_flags(&meta, run_time, &mut flags);
                }
            }
        }

        entries.push(ToolchainEntry {
            manager: *manager,
            name: name.clone(),
            version: version.clone(),
            source: resolved_source,
            sha256: None,
            flags,
        });
    }

    let mut new_path_indices = Vec::new();
    for (name, (full_path, sha)) in &after.path_bins {
        let changed = match base.path_bins.get(name) {
            None => true,
            Some((prev_path, prev_sha)) => prev_path != full_path || prev_sha != sha,
        };
        if !changed {
            continue;
        }

        let mut flags = Vec::new();
        let mut source = Some(full_path.clone());
        for (idx, obs) in observed.iter().enumerate() {
            if matches_observed(name, obs) {
                match obs.kind {
                    ObservedInstallKind::RawUrl => {
                        if let Some(url) = &obs.url {
                            source = Some(url.clone());
                            flags.push(ToolchainFlag::RawUrlInstall { url: url.clone() });
                        }
                    }
                    ObservedInstallKind::PipedShell => {
                        matched_piped.insert(idx);
                        if let Some(url) = &obs.url {
                            source = Some(url.clone());
                        }
                        flags.push(ToolchainFlag::PipedShellInstall { command: obs.command.clone() });
                    }
                }
            }
        }
        new_path_indices.push(entries.len());
        entries.push(ToolchainEntry {
            manager: PackageManager::Path,
            name: name.clone(),
            version: "binary".to_string(),
            source,
            sha256: sha.clone(),
            flags,
        });
    }

    // Any piped-shell installer that did not match a specific package/binary name
    // still gets recorded as an informational annotation (attached to new PATH
    // binaries if present, or as a standalone PATH entry when nothing matched).
    for (idx, obs) in observed.iter().enumerate() {
        if obs.kind != ObservedInstallKind::PipedShell || matched_piped.contains(&idx) {
            continue;
        }
        if !new_path_indices.is_empty() {
            for &entry_idx in &new_path_indices {
                entries[entry_idx]
                    .flags
                    .push(ToolchainFlag::PipedShellInstall { command: obs.command.clone() });
            }
        } else {
            entries.push(ToolchainEntry {
                manager: PackageManager::Path,
                name: obs.target.clone().unwrap_or_else(|| "piped-installer".into()),
                version: "script".to_string(),
                source: obs.url.clone(),
                sha256: None,
                flags: vec![ToolchainFlag::PipedShellInstall { command: obs.command.clone() }],
            });
        }
    }

    ToolchainLedger::from_entries(entries)
}

fn apply_registry_flags(meta: &RegistryMetadata, run_time: DateTime<Utc>, flags: &mut Vec<ToolchainFlag>) {
    if !meta.known {
        flags.push(ToolchainFlag::RegistryUnknown);
        return;
    }
    if let Some(published) = meta.first_published_at {
        let age = run_time.signed_duration_since(published);
        if age < Duration::days(RECENTLY_PUBLISHED_WINDOW_DAYS) {
            let days = if age.num_days() < 0 { 0 } else { age.num_days() as u64 };
            flags.push(ToolchainFlag::RecentlyPublished { published_days_ago: days });
        }
    }
}

#[cfg(test)]
#[path = "toolchain_tests.rs"]
mod tests;
