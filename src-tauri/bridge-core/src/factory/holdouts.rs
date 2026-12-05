//! Out-of-repo holdout scenarios.
//!
//! A holdout is a test the builder never sees, kept the way an ML holdout
//! set is kept (the design StrongDM describes for its software factory). Its
//! files live in the owner's store, never in Git, and are written only into
//! the verifier's sandbox, outside the repository tree. When one fails, the
//! builder hears only the owner-written `symptom`; [`Sanitizer`] is a second
//! guard that drops any line that would quote the scenario.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::canonical::{canonical_json_of, sha256_hex};
use super::sandbox::is_contained_path;
use crate::BridgeError;

pub const MAX_HOLDOUT_FILES: usize = 32;
/// All files of one holdout together.
pub const MAX_HOLDOUT_BYTES: usize = 64 * 1024;
pub const MAX_SYMPTOM_CHARS: usize = 600;
pub const MAX_HOLDOUT_NAME_CHARS: usize = 120;
pub const DEFAULT_HOLDOUT_TIMEOUT_SECONDS: u32 = 600;
pub const MAX_HOLDOUT_TIMEOUT_SECONDS: u32 = 3600;
const MAX_RUNNER_ARGS: usize = 64;
/// Lines shorter than this are too common ("}", "fi") to count as a leak.
const LEAK_MIN_CHARS: usize = 8;

/// What `scenario_spec_json` holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HoldoutSpec {
    /// What the builder is told when this scenario fails. Written by the
    /// owner as observable behaviour, never as the scenario itself.
    pub symptom: String,
    pub files: BTreeMap<String, String>,
    pub timeout_seconds: u32,
}

/// A holdout ready to run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holdout {
    pub id: String,
    pub name: String,
    pub spec: HoldoutSpec,
    pub runner_cmd: Vec<String>,
}

impl Holdout {
    /// SHA-256 over the canonical scenario and command. Bound into the
    /// attestation without revealing either.
    pub fn digest(&self) -> Result<String, BridgeError> {
        let value = serde_json::json!({"name": self.name, "spec": self.spec, "runnerCmd": self.runner_cmd});
        Ok(sha256_hex(canonical_json_of(&value)?.as_bytes()))
    }
}

/// Check a holdout before it is stored.
pub fn validate(name: &str, spec: &HoldoutSpec, runner_cmd: &[String]) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_HOLDOUT_NAME_CHARS {
        return Err(format!("A holdout name is 1 to {MAX_HOLDOUT_NAME_CHARS} characters."));
    }
    let symptom = spec.symptom.trim();
    if symptom.is_empty() || symptom.chars().count() > MAX_SYMPTOM_CHARS {
        return Err(format!("A symptom is 1 to {MAX_SYMPTOM_CHARS} characters."));
    }
    if runner_cmd.is_empty() || runner_cmd.len() > MAX_RUNNER_ARGS || runner_cmd[0].trim().is_empty() {
        return Err(format!("The runner command is 1 to {MAX_RUNNER_ARGS} arguments."));
    }
    if runner_cmd.iter().any(|arg| arg.contains('\0')) {
        return Err("The runner command holds a NUL.".into());
    }
    if spec.files.len() > MAX_HOLDOUT_FILES {
        return Err(format!("A holdout has at most {MAX_HOLDOUT_FILES} files."));
    }
    let total: usize = spec.files.iter().map(|(path, body)| path.len() + body.len()).sum();
    if total > MAX_HOLDOUT_BYTES {
        return Err("A holdout's files are at most 64 KiB together.".into());
    }
    for path in spec.files.keys() {
        if !is_contained_path(path) || path.contains('\0') {
            return Err(format!("`{path}` is not a relative path inside the holdout."));
        }
    }
    if spec.timeout_seconds == 0 || spec.timeout_seconds > MAX_HOLDOUT_TIMEOUT_SECONDS {
        return Err(format!("A holdout times out after 1 to {MAX_HOLDOUT_TIMEOUT_SECONDS} seconds."));
    }
    // A symptom that quotes the scenario would hand it to the builder.
    let sanitizer = Sanitizer::new(std::slice::from_ref(&Holdout {
        id: String::new(),
        name: String::new(),
        spec: HoldoutSpec { symptom: String::new(), files: spec.files.clone(), timeout_seconds: 1 },
        runner_cmd: runner_cmd.to_vec(),
    }));
    if sanitizer.leaks(symptom) {
        return Err("The symptom quotes the scenario's files or command; describe what goes wrong instead.".into());
    }
    Ok(())
}

/// Parse a stored spec. Unknown fields are refused.
pub fn parse_spec(json: &str) -> Result<HoldoutSpec, String> {
    serde_json::from_str(json).map_err(|error| format!("The holdout scenario is not valid: {error}"))
}

/// Removes anything that could reveal a holdout from text bound for the
/// builder: lines holding a scenario file's line, its command, or its name.
pub struct Sanitizer {
    needles: Vec<String>,
}

impl Sanitizer {
    pub fn new(holdouts: &[Holdout]) -> Self {
        let mut needles = Vec::new();
        for holdout in holdouts {
            let name = holdout.name.trim();
            if name.chars().count() >= 4 {
                needles.push(name.to_lowercase());
            }
            let command = holdout.runner_cmd.join(" ");
            if command.trim().chars().count() >= LEAK_MIN_CHARS {
                needles.push(command.trim().to_lowercase());
            }
            for (path, body) in &holdout.spec.files {
                if path.chars().count() >= LEAK_MIN_CHARS {
                    needles.push(path.to_lowercase());
                }
                for line in body.lines().map(str::trim).filter(|line| line.chars().count() >= LEAK_MIN_CHARS) {
                    needles.push(line.to_lowercase());
                }
            }
        }
        needles.sort();
        needles.dedup();
        Self { needles }
    }

    /// Whether `text` holds any part of a holdout.
    pub fn leaks(&self, text: &str) -> bool {
        let lower = text.to_lowercase();
        self.needles.iter().any(|needle| lower.contains(needle.as_str()))
    }

    /// `text` without the lines that leak, and how many were dropped.
    pub fn clean(&self, text: &str) -> (String, usize) {
        let mut dropped = 0;
        let kept: Vec<&str> = text
            .lines()
            .filter(|line| {
                let leak = self.leaks(line);
                dropped += usize::from(leak);
                !leak
            })
            .collect();
        (kept.join("\n"), dropped)
    }
}

#[cfg(test)]
#[path = "holdouts_tests.rs"]
mod tests;
