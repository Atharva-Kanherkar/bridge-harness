//! The machines a person's SSH config names, to pick from when adding one.
//!
//! Reading `Include` and quoted words follows T3 Code
//! (`packages/ssh/src/config.ts`, MIT; see THIRD_PARTY_NOTICES.md). Nothing is
//! resolved for the connection itself: `ssh` reads the config again for that.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::ssh::Target;

const MAX_FILE: u64 = 1024 * 1024;
/// Entries that hold a key for Git, not a machine to work on.
const GIT_HOSTS: &[&str] = &["github.com", "gitlab.com", "bitbucket.org", "ssh.github.com", "altssh.gitlab.com", "ssh.dev.azure.com", "codeberg.org"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshHost {
    /// What to type after `ssh`.
    pub name: String,
    /// The address behind the name, when the config writes it plainly.
    pub host_name: Option<String>,
}

/// The hosts `config` names, in its order. A missing or unreadable file names
/// none, as for `ssh`.
pub fn read(config: &Path, home: &Path) -> Vec<SshHost> {
    let mut reader = Reader { home, seen: HashSet::new(), hosts: Vec::new() };
    reader.file(config, &mut Vec::new());
    let git = |host: &SshHost| {
        let address = host.host_name.as_deref().unwrap_or(&host.name);
        GIT_HOSTS.iter().any(|known| known.eq_ignore_ascii_case(address))
    };
    reader.hosts.retain(|host| !git(host) && Target::parse(&host.name).is_ok_and(|target| target.host == host.name));
    reader.hosts
}

struct Reader<'a> {
    home: &'a Path,
    seen: HashSet<PathBuf>,
    hosts: Vec<SshHost>,
}

impl Reader<'_> {
    /// `block` holds the names the current lines are about. An included file
    /// starts in the block that includes it.
    fn file(&mut self, path: &Path, block: &mut Vec<String>) {
        // The config may include a pipe or a device, which would never end.
        let plain = std::fs::metadata(path).is_ok_and(|found| found.is_file() && found.len() <= MAX_FILE);
        let Ok(real) = path.canonicalize() else { return };
        if !plain || !self.seen.insert(real) {
            return;
        }
        let Ok(bytes) = std::fs::read(path) else { return };
        for line in String::from_utf8_lossy(&bytes).lines() {
            let mut words = words(line).into_iter();
            let Some(keyword) = words.next() else { continue };
            match keyword.to_ascii_lowercase().as_str() {
                "host" => {
                    *block = words.filter(|name| !name.contains(['*', '?', '!'])).collect();
                    for name in block.iter() {
                        if !self.hosts.iter().any(|host| host.name == *name) {
                            self.hosts.push(SshHost { name: name.clone(), host_name: None });
                        }
                    }
                }
                "match" => block.clear(),
                "hostname" => {
                    if let Some(value) = words.next() {
                        self.address(block, &value);
                    }
                }
                "include" => {
                    for pattern in words {
                        for included in self.included(&pattern) {
                            self.file(&included, &mut block.clone());
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// `ssh` keeps the first address it reads for a host.
    fn address(&mut self, block: &[String], value: &str) {
        for host in self.hosts.iter_mut().filter(|host| host.host_name.is_none() && block.contains(&host.name)) {
            let address = value.replace("%h", &host.name);
            if !address.contains(['%', '$']) && address != host.name {
                host.host_name = Some(address);
            }
        }
    }

    fn included(&self, pattern: &str) -> Vec<PathBuf> {
        let home = PathBuf::from(glob::Pattern::escape(&self.home.to_string_lossy()));
        let path = match pattern.strip_prefix("~/") {
            Some(rest) => home.join(rest),
            None => home.join(".ssh").join(pattern),
        };
        let options = glob::MatchOptions { require_literal_separator: true, require_literal_leading_dot: true, ..Default::default() };
        path.to_str()
            .and_then(|path| glob::glob_with(path, options).ok())
            .map(|found| found.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }
}

/// The words of a config line: `Keyword value`, `Keyword=value`, quotes, and
/// `#` before a word for a comment. A line with an open quote has none.
fn words(line: &str) -> Vec<String> {
    let line = line.trim();
    let end = line.find(|c: char| c.is_whitespace() || c == '=').unwrap_or(line.len());
    let (keyword, rest) = line.split_at(end);
    if keyword.is_empty() || keyword.starts_with('#') {
        return Vec::new();
    }
    let rest = rest.trim_start();
    let mut rest = rest.strip_prefix('=').unwrap_or(rest).chars().peekable();
    let mut words = vec![keyword.to_owned()];
    let mut word: Option<String> = None;
    let mut quote = None;
    while let Some(c) = rest.next() {
        match c {
            '\\' if rest.peek().is_some_and(|next| matches!(next, '"' | '\'' | '\\') || (quote.is_none() && *next == ' ')) => {
                word.get_or_insert_default().extend(rest.next());
            }
            _ if quote == Some(c) => quote = None,
            _ if quote.is_some() => word.get_or_insert_default().push(c),
            '"' | '\'' => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            _ if c.is_whitespace() => words.extend(word.take()),
            '#' if word.is_none() => break,
            _ => word.get_or_insert_default().push(c),
        }
    }
    if quote.is_some() {
        return Vec::new();
    }
    words.extend(word);
    words
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home(files: &[(&str, &str)]) -> tempfile::TempDir {
        let home = tempfile::Builder::new().prefix("home[1]").tempdir().unwrap();
        for (path, text) in files {
            let path = home.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        home
    }

    fn found(home: &tempfile::TempDir) -> Vec<(String, Option<String>)> {
        read(&home.path().join(".ssh/config"), home.path()).into_iter().map(|host| (host.name, host.host_name)).collect()
    }

    fn host(name: &str, address: Option<&str>) -> (String, Option<String>) {
        (name.to_owned(), address.map(str::to_owned))
    }

    #[test]
    fn names_come_from_host_lines_without_patterns() {
        let home = home(&[(
            ".ssh/config",
            "# Host commented\nHost devbox spare\n  HostName 192.0.2.10\n  HostName 192.0.2.99\n\nHOST=\"quoted\" # note\n\tHostname = %h.example.com\n\
             Host *.corp !bad web?\n  HostName pattern.example.com\nHost bare\nHost devbox\n  User me\nHost \"open\n",
        )]);
        assert_eq!(
            found(&home),
            [host("devbox", Some("192.0.2.10")), host("spare", Some("192.0.2.10")), host("quoted", Some("quoted.example.com")), host("bare", None)]
        );
    }

    #[test]
    fn included_files_are_read_once_and_in_order() {
        let home = home(&[
            (".ssh/config", "Include ~/.orb/ssh/config conf.d/* missing\nHost last\n"),
            (".orb/ssh/config", "Host orb\n  HostName 127.0.0.1\n  Include ~/.ssh/config\n"),
            (".ssh/conf.d/b", "Host two\n"),
            (".ssh/conf.d/a", "Host one\n"),
            (".ssh/conf.d/.hidden", "Host hidden\n"),
        ]);
        assert_eq!(found(&home), [host("orb", Some("127.0.0.1")), host("one", None), host("two", None), host("last", None)]);
    }

    #[test]
    fn an_include_does_not_change_the_block_around_it() {
        let home = home(&[(".ssh/config", "Host a\n  Include extra\n  HostName a.example.com\n"), (".ssh/extra", "User me\nHost b\n")]);
        assert_eq!(found(&home), [host("a", Some("a.example.com")), host("b", None)]);
    }

    #[test]
    fn git_hosts_and_names_bridge_cannot_use_are_left_out() {
        let home = home(&[(
            ".ssh/config",
            "Host github.com\nHost work-git\n  HostName ssh.github.com\nHost -oProxyCommand=x\nHost a:22\nHost box;rm\nMatch host box\n  HostName other\nHost box\n",
        )]);
        assert_eq!(found(&home), [host("box", None)]);
    }

    #[test]
    fn no_config_names_no_hosts() {
        let home = tempfile::tempdir().unwrap();
        assert!(found(&home).is_empty());
        std::fs::create_dir_all(home.path().join(".ssh/config")).unwrap();
        assert!(found(&home).is_empty());
    }
}
