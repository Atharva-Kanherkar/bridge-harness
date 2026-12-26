//! Which commands install a repository in a sandbox, and the sites they need.
//!
//! Read from the lockfiles of the commit a sandbox starts from. The person
//! sees the result on the plan card and may change it. The repository is not
//! trusted: only plain folder names and versions from it enter a command.

use std::collections::BTreeSet;
use std::path::Path;

use bridge_protocol::messages::AutoSandboxSetup;
use serde_json::Value;

use super::host_delivery::git_stdout;

/// Folders with a lockfile that are installed, nearest to the root first.
const MAX_FOLDERS: usize = 8;
const MAX_DEPTH: usize = 3;
/// Lockfiles here belong to tests, examples or somebody else's code.
const LEFT_OUT: &[&str] = &["node_modules", "vendor", "third_party", "testdata", "fixtures", "__fixtures__", "test", "tests", "e2e", "examples", "example", "templates"];
const FILES: &[&str] =
    &["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "uv.lock", "requirements.txt", "Cargo.lock", "go.mod"];
/// How lockfiles write a download from GitHub. A plain address is not one:
/// npm notes funding pages there.
const FROM_GITHUB: &[&str] = &["git+https://github.com", "git+ssh://git@github.com", "codeload.github.com", "git = \"https://github.com", "git@github.com:", "\"github:"];

const NPM: &[&str] = &["registry.npmjs.org"];
const YARN: &[&str] = &["registry.yarnpkg.com", "registry.npmjs.org"];
const COREPACK: &[&str] = &["repo.yarnpkg.com"];
const PYPI: &[&str] = &["pypi.org", "files.pythonhosted.org"];
const GITHUB: &[&str] = &["github.com", "codeload.github.com"];
const GITHUB_RELEASES: &[&str] = &["github.com", "release-assets.githubusercontent.com"];
const RUSTUP: &[&str] = &["sh.rustup.rs", "static.rust-lang.org"];
const CRATES: &[&str] = &["index.crates.io", "static.crates.io"];
const GO_TOOL: &[&str] = &["go.dev", "dl.google.com"];
const GO_MODULES: &[&str] = &["proxy.golang.org", "sum.golang.org"];

const GET_UV: &str = "curl -fsSL https://github.com/astral-sh/uv/releases/latest/download/uv-$(uname -m)-unknown-linux-gnu.tar.gz | tar -xz -C /usr/local/bin --strip-components 1";
const GET_RUST: &str = "curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal -c rustfmt -c clippy && ln -sf ~/.cargo/bin/* /usr/local/bin/";
const GET_GO: &str = "curl -fsSL https://go.dev/dl/$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -1).linux-$(dpkg --print-architecture).tar.gz | tar -xz -C /usr/local && ln -sf /usr/local/go/bin/* /usr/local/bin/";

/// The files of one commit.
pub trait Files {
    /// Every path, relative to the root.
    fn paths(&self) -> Vec<String>;
    fn read(&self, path: &str) -> Option<String>;
}

pub struct Commit<'a> {
    pub repo: &'a Path,
    pub commit: &'a str,
}

impl Files for Commit<'_> {
    fn paths(&self) -> Vec<String> {
        let listed = git_stdout(self.repo, &["ls-tree", "-r", "-z", "--name-only", "--full-tree", self.commit]);
        listed.map_or_else(Vec::new, |text| text.split('\0').filter(|path| !path.is_empty()).map(str::to_string).collect())
    }

    fn read(&self, path: &str) -> Option<String> {
        git_stdout(self.repo, &["show", &format!("{}:{path}", self.commit)])
    }
}

#[derive(Default)]
struct Plan {
    /// Tools the sandbox image does not have, in the order they are needed.
    tools: Vec<String>,
    installs: Vec<String>,
    sites: BTreeSet<&'static str>,
}

impl Plan {
    fn tool(&mut self, command: impl Into<String>, sites: &[&'static str]) {
        let command = command.into();
        if !self.tools.contains(&command) {
            self.tools.push(command);
        }
        self.sites.extend(sites);
    }

    fn install(&mut self, folder: &str, command: &str, sites: &[&'static str]) {
        self.installs.push(if folder.is_empty() { command.into() } else { format!("cd {folder} && {command}") });
        self.sites.extend(sites);
    }
}

/// What to install, from the lockfiles in `files`. Empty when there is none.
pub fn propose(files: &dyn Files) -> AutoSandboxSetup {
    let mut plan = Plan::default();
    for (folder, names) in folders(files.paths()) {
        let folder = Folder { files, path: &folder, names: &names };
        folder.javascript(&mut plan);
        folder.python(&mut plan);
        folder.rust(&mut plan);
        folder.go(&mut plan);
    }
    let Plan { tools, installs, sites } = plan;
    AutoSandboxSetup { sites: sites.into_iter().map(str::to_string).collect(), install: tools.into_iter().chain(installs).collect() }
}

/// The folders to install, each with its lockfiles.
fn folders(paths: Vec<String>) -> Vec<(String, BTreeSet<String>)> {
    let mut found: std::collections::BTreeMap<(usize, String), BTreeSet<String>> = Default::default();
    for path in paths {
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", &path));
        let depth = folder.split('/').filter(|part| !part.is_empty()).count();
        if FILES.contains(&name) && depth <= MAX_DEPTH && folder.split('/').all(wanted) {
            found.entry((depth, folder.to_string())).or_default().insert(name.to_string());
        }
    }
    found.into_iter().map(|((_, folder), names)| (folder, names)).take(MAX_FOLDERS).collect()
}

fn wanted(part: &str) -> bool {
    !part.starts_with(['.', '-']) && part.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) && !LEFT_OUT.contains(&part)
}

/// `1.2.3` or `1.2.3-rc.1`, and nothing a shell could read.
fn plain_version(text: &str) -> Option<&str> {
    let version = text.split('+').next()?;
    let plain = version.starts_with(|c: char| c.is_ascii_digit()) && version.len() <= 40 && version.chars().all(|c| c.is_ascii_alphanumeric() || ".-".contains(c));
    plain.then_some(version)
}

struct Folder<'a> {
    files: &'a dyn Files,
    path: &'a str,
    names: &'a BTreeSet<String>,
}

impl Folder<'_> {
    fn has(&self, name: &str) -> bool {
        self.names.contains(name)
    }

    fn read(&self, name: &str) -> String {
        let path = if self.path.is_empty() { name.to_string() } else { format!("{}/{name}", self.path) };
        self.files.read(&path).unwrap_or_default()
    }

    fn uses_github(&self, plan: &mut Plan, lockfile: &str) {
        if FROM_GITHUB.iter().any(|mark| lockfile.contains(mark)) {
            plan.sites.extend(GITHUB);
        }
    }

    /// The version of `manager` that `package.json` pins.
    fn pinned(&self, manager: &str) -> Option<String> {
        let package: Value = serde_json::from_str(&self.read("package.json")).ok()?;
        let (name, version) = package.get("packageManager")?.as_str()?.split_once('@')?;
        (name == manager).then(|| plain_version(version).map(str::to_string))?
    }

    fn javascript(&self, plan: &mut Plan) {
        let lockfile = if self.has("bun.lock") || self.has("bun.lockb") {
            let version = self.pinned("bun").unwrap_or_else(|| "1".into());
            plan.tool(format!("npm install -g bun@{version}"), NPM);
            plan.install(self.path, "bun install --frozen-lockfile", NPM);
            self.read("bun.lock")
        } else if self.has("pnpm-lock.yaml") {
            let lockfile = self.read("pnpm-lock.yaml");
            let version = self.pinned("pnpm").unwrap_or_else(|| pnpm_for(&lockfile).into());
            plan.tool(format!("npm install -g pnpm@{version}"), NPM);
            plan.install(self.path, "pnpm install --frozen-lockfile", NPM);
            lockfile
        } else if self.has("yarn.lock") {
            let lockfile = self.read("yarn.lock");
            if lockfile.contains("__metadata:") {
                plan.tool("corepack enable", COREPACK);
                plan.install(self.path, "COREPACK_ENABLE_DOWNLOAD_PROMPT=0 yarn install --immutable", YARN);
            } else {
                plan.install(self.path, "yarn install --frozen-lockfile", YARN);
            }
            lockfile
        } else if self.has("package-lock.json") || self.has("npm-shrinkwrap.json") {
            plan.install(self.path, "npm ci", NPM);
            self.read(if self.has("package-lock.json") { "package-lock.json" } else { "npm-shrinkwrap.json" })
        } else {
            return;
        };
        self.uses_github(plan, &lockfile);
    }

    fn python(&self, plan: &mut Plan) {
        let (command, name) = if self.has("uv.lock") {
            ("uv sync --frozen", "uv.lock")
        } else if self.has("requirements.txt") {
            ("uv venv --allow-existing && uv pip install -r requirements.txt", "requirements.txt")
        } else {
            return;
        };
        // uv also gets the Python version a project asks for from there.
        plan.tool(GET_UV, GITHUB_RELEASES);
        plan.install(self.path, command, PYPI);
        self.uses_github(plan, &self.read(name));
    }

    fn rust(&self, plan: &mut Plan) {
        if self.has("Cargo.lock") {
            plan.tool(GET_RUST, RUSTUP);
            plan.install(self.path, "cargo fetch --locked", CRATES);
            self.uses_github(plan, &self.read("Cargo.lock"));
        }
    }

    fn go(&self, plan: &mut Plan) {
        if self.has("go.mod") {
            plan.tool(GET_GO, GO_TOOL);
            // Many home routers refuse the DNS extension Go sends by default,
            // and Go does not ask again without it.
            plan.install(self.path, "GODEBUG=netedns0=0 go mod download", GO_MODULES);
        }
    }
}

/// The pnpm that writes this lockfile format.
fn pnpm_for(lockfile: &str) -> &'static str {
    let format = lockfile.lines().find_map(|line| line.strip_prefix("lockfileVersion:")).unwrap_or_default().trim().trim_matches(['\'', '"']);
    match format.split('.').next() {
        Some("5") => "7",
        Some("6") => "8",
        _ => "9",
    }
}

#[cfg(test)]
#[path = "repo_install_tests.rs"]
mod tests;
