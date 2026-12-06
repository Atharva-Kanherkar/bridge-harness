//! GitHub CODEOWNERS: which owners a changed path needs, and whether a
//! Bridge person is one of them.
//!
//! Semantics follow GitHub's "About code owners": gitignore-style patterns,
//! the last matching line wins, `!` negation and `[ ]` ranges are not
//! supported, and a line that cannot be parsed is skipped. A pattern with no
//! owners is valid and leaves its paths unowned. Each pattern compiles to
//! one anchored regex, the approach hmarr/codeowners (MIT) takes; this is a
//! fresh implementation, not a copy.
//!
//! Only `@org/team` owners can approve in Bridge: team membership is
//! something Bridge Cloud knows for certain. An `@user` or email entry
//! names someone Bridge cannot verify, so it never approves on its own.

use regex::Regex;

/// One parsed line: its pattern, compiled, and its owners in file order.
#[derive(Debug, Clone)]
pub struct Rule {
    pub pattern: String,
    pub owners: Vec<String>,
    matcher: Regex,
}

impl Rule {
    pub fn matches(&self, path: &str) -> bool {
        self.matcher.is_match(path.trim_start_matches('/'))
    }
}

/// Where GitHub looks for the file, in its order of preference.
pub const LOCATIONS: [&str; 3] = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/// The rules in `text`, skipping comments, blank lines and invalid lines.
pub fn parse(text: &str) -> Vec<Rule> {
    text.lines().filter_map(parse_line).collect()
}

fn parse_line(line: &str) -> Option<Rule> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let mut tokens = line.split_whitespace();
    let pattern = tokens.next()?;
    let mut owners = Vec::new();
    for token in tokens {
        // An inline comment ends the owners.
        if token.starts_with('#') {
            break;
        }
        if !is_owner(token) {
            return None;
        }
        owners.push(token.to_owned());
    }
    let matcher = compile(pattern)?;
    Some(Rule { pattern: pattern.to_owned(), owners, matcher })
}

/// `@name`, `@org/team` or an email address.
pub fn is_owner(token: &str) -> bool {
    let name_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
    if let Some(handle) = token.strip_prefix('@') {
        return match handle.split_once('/') {
            Some((org, team)) => !org.is_empty() && !team.is_empty() && org.chars().all(name_char) && team.chars().all(name_char),
            None => !handle.is_empty() && handle.chars().all(name_char),
        };
    }
    match token.split_once('@') {
        Some((local, domain)) => !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !token.chars().any(char::is_whitespace),
        None => false,
    }
}

/// The team slug of an `@org/team` owner.
pub fn team_slug(owner: &str) -> Option<&str> {
    owner.strip_prefix('@')?.split_once('/').map(|(_, team)| team)
}

/// A Bridge team name as a GitHub team slug: lower case, runs of anything
/// but letters and digits as one `-`.
pub fn slugify(name: &str) -> String {
    let mut slug = String::with_capacity(name.len());
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    slug.trim_end_matches('-').to_owned()
}

/// A gitignore-style pattern as one anchored regex, `None` when it cannot be read.
pub(super) fn compile(pattern: &str) -> Option<Regex> {
    if pattern.starts_with('!') || pattern.contains('[') || pattern.contains(']') || pattern.starts_with("\\#") {
        return None;
    }
    let directory_only = pattern.ends_with('/') && pattern.len() > 1;
    let body = pattern.trim_end_matches('/');
    let anchored = body.starts_with('/') || body.contains('/');
    let body = body.trim_start_matches('/');
    if body.is_empty() {
        return None;
    }

    let mut regex = String::from(if anchored { "^" } else { "^(?:.*/)?" });
    let segments: Vec<&str> = body.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        let last = index + 1 == segments.len();
        if *segment == "**" {
            // `a/**/b` and a leading `**/` cross any number of directories;
            // a trailing `/**` is everything inside.
            regex.push_str(if last { ".*" } else { "(?:.*/)?" });
            continue;
        }
        for c in segment.chars() {
            match c {
                '*' => regex.push_str("[^/]*"),
                '?' => regex.push_str("[^/]"),
                other => regex.push_str(&regex::escape(&other.to_string())),
            }
        }
        if !last {
            regex.push('/');
        }
    }

    let last = segments.last().copied().unwrap_or_default();
    if directory_only {
        regex.push_str("/.*");
    } else if last != "**" && !last.contains('*') && !last.contains('?') {
        // A bare name is a file or a directory of that name.
        regex.push_str("(?:/.*)?");
    }
    regex.push('$');
    Regex::new(&regex).ok()
}

/// The owners of `path`: those of the last rule that matches it.
pub fn owners_for<'r>(rules: &'r [Rule], path: &str) -> &'r [String] {
    rules.iter().rev().find(|rule| rule.matches(path)).map_or(&[], |rule| rule.owners.as_slice())
}

/// Every owner any of `paths` needs, deduplicated, in first-seen order.
pub fn owners_for_paths<'p>(rules: &[Rule], paths: impl IntoIterator<Item = &'p str>) -> Vec<String> {
    let mut owners: Vec<String> = Vec::new();
    for path in paths {
        for owner in owners_for(rules, path) {
            if !owners.contains(owner) {
                owners.push(owner.clone());
            }
        }
    }
    owners
}

/// Whether someone in teams named `team_names` is one of `owners`.
pub fn team_approves<'t>(owners: &[String], team_names: impl IntoIterator<Item = &'t str>) -> bool {
    let slugs: Vec<String> = team_names.into_iter().map(slugify).collect();
    owners.iter().filter_map(|owner| team_slug(owner)).any(|team| slugs.iter().any(|slug| slug.eq_ignore_ascii_case(team)))
}

/// Whether any of `owners` is a team, the only kind that can approve.
pub fn has_team(owners: &[String]) -> bool {
    owners.iter().any(|owner| team_slug(owner).is_some())
}

#[cfg(test)]
#[path = "codeowners_tests.rs"]
mod tests;
