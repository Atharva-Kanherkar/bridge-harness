//! Permission-bypass flags in the agent arguments another tool hands over on
//! import. An imported setup item is inert, but nothing that comes from
//! another tool may switch off an agent's permission checks without the person
//! choosing that in Bridge, so importers leave these flags out and say so.

use crate::import_bundle::BundleWarning;

/// The diagnostic code for a setup item that came over without one of these
/// flags. The import job turns it into a line of the Import result.
pub const DROPPED_CODE: &str = "permission_bypass_flag_dropped";

/// Flags that switch permission checks off in whichever agent takes them, and
/// are specific enough that no other program means something else by them.
const BYPASS_FLAGS: &[&str] = &[
    "--dangerously-skip-permissions",             // Claude Code, Antigravity
    "--allow-dangerously-skip-permissions",       // Claude Code
    "--dangerously-bypass-approvals-and-sandbox", // Codex
    "--dangerously-bypass-hook-trust",            // Codex
    "--dangerously-allow-all",                    // Amp
    "--skip-permissions-unsafe",                  // Factory Droid
    "--yolo",                                     // Codex, Gemini, Copilot, Cursor, Hermes, Qwen
    "--allow-all-tools",                          // Copilot
    "--trust-all-tools",                          // Kiro
    "--always-approve",                           // Grok
    "--auto-approve",                             // Mistral Vibe
];

/// Short or generic spellings that mean a bypass only to one agent, keyed by
/// that agent's preset or binary name. `npx -y` must keep its `-y`.
const AGENT_FLAGS: &[(&str, &[&str])] = &[
    ("gemini", &["-y"]),
    ("qwen", &["-y"]),
    ("cursor-agent", &["-f", "--force"]),
    ("copilot", &["--allow-all"]),
];

/// Whether `flag` with `value` switches permission checks off.
fn bypass_value(flag: &str, value: &str) -> bool {
    let value = unquote(value);
    match flag {
        "--permission-mode" => matches!(value, "bypassPermissions" | "dangerous"), // Claude Code, Devin
        "--approval-mode" => value == "yolo",                                      // Gemini, Qwen
        "-s" | "--sandbox" => value == "danger-full-access",                       // Codex
        "-c" | "--config" => value
            .split_once('=')
            .is_some_and(|(key, setting)| key.trim() == "sandbox_mode" && unquote(setting.trim()) == "danger-full-access"),
        _ => false,
    }
}

fn takes_value(flag: &str) -> bool {
    matches!(flag, "--permission-mode" | "--approval-mode" | "-s" | "--sandbox" | "-c" | "--config")
}

/// `value` without one pair of shell quotes around it.
fn unquote(value: &str) -> &str {
    for quote in ['"', '\''] {
        if let Some(inner) = value.strip_prefix(quote).and_then(|rest| rest.strip_suffix(quote)) {
            return inner;
        }
    }
    value
}

/// What is left of some arguments, and the bypass flags left out of them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Stripped {
    pub kept: Vec<String>,
    pub dropped: Vec<String>,
}

impl Stripped {
    pub fn warning(&self) -> Option<BundleWarning> {
        warning(&self.dropped)
    }
}

/// The warning for a setup item that came over without `dropped`.
pub fn warning(dropped: &[String]) -> Option<BundleWarning> {
    let mut names: Vec<&str> = Vec::new();
    for name in dropped {
        if !names.contains(&name.as_str()) {
            names.push(name);
        }
    }
    if names.is_empty() {
        return None;
    }
    let (it, turns) = if names.len() == 1 { ("it", "turns") } else { ("they", "turn") };
    Some(BundleWarning {
        code: DROPPED_CODE.into(),
        message: format!(
            "Bridge left out {}: {it} {turns} off the agent's permission checks.",
            names.join(", ")
        ),
    })
}

/// The file name of a command's program: `/usr/local/bin/claude --x` and
/// `FOO=1 claude` are both `claude`.
pub fn program(command: &str) -> Option<&str> {
    let token = command.split_whitespace().find(|token| !token.contains('='))?;
    Some(unquote(token).rsplit('/').next().unwrap_or(token))
}

/// Leave the permission-bypass flags out of `args`. `agents` are the names
/// the agent goes by (a preset, a program) for flags only it gives that sense.
pub fn strip_args<S: AsRef<str>>(agents: &[&str], args: &[S]) -> Stripped {
    let agent_flags: Vec<&str> = AGENT_FLAGS
        .iter()
        .filter(|(agent, _)| agents.contains(agent))
        .flat_map(|(_, flags)| flags.iter().copied())
        .collect();
    let mut out = Stripped::default();
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_ref();
        let (name, inline) = match unquote(arg).split_once('=') {
            Some((name, value)) if name.starts_with('-') => (name, Some(value)),
            _ => (unquote(arg), None),
        };
        if takes_value(name) {
            let value = inline.or_else(|| args.get(index + 1).map(AsRef::as_ref));
            if let Some(value) = value.filter(|value| bypass_value(name, value)) {
                out.dropped.push(format!("{name} {value}"));
                index += if inline.is_some() { 1 } else { 2 };
                continue;
            }
        } else if BYPASS_FLAGS.contains(&name) || agent_flags.contains(&name) {
            out.dropped.push(name.to_owned());
            index += 1;
            continue;
        }
        out.kept.push(arg.to_owned());
        index += 1;
    }
    out
}

/// Leave the permission-bypass flags out of a whole command line, which a
/// tool may store with its arguments in it. A line without one comes back
/// as it was; one with one comes back with its words single-spaced.
pub fn strip_command(agents: &[&str], command: &str) -> (String, Vec<String>) {
    let mut names: Vec<&str> = agents.to_vec();
    names.extend(program(command));
    let words: Vec<&str> = command.split_whitespace().collect();
    let stripped = strip_args(&names, &words);
    if stripped.dropped.is_empty() {
        return (command.to_owned(), Vec::new());
    }
    (stripped.kept.join(" "), stripped.dropped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(agents: &[&str], values: &[&str]) -> (Vec<String>, Vec<String>) {
        let out = strip_args(agents, values);
        (out.kept, out.dropped)
    }

    fn owned(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn every_bypass_flag_superset_seeds_is_left_out_and_the_rest_kept() {
        // Superset's built-in agents, as its own presets seed them.
        let seeded: &[(&str, &[&str], &[&str])] = &[
            ("claude", &["--dangerously-skip-permissions"], &[]),
            ("codex", &["--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"], &[]),
            ("agy", &["--dangerously-skip-permissions"], &[]),
            ("hermes", &["chat", "--yolo"], &["chat"]),
            ("kiro-cli", &["chat", "--trust-all-tools"], &["chat"]),
            ("grok", &["--always-approve"], &[]),
            ("vibe", &["--trust", "--auto-approve"], &["--trust"]),
            ("devin", &["--permission-mode", "dangerous"], &[]),
            ("copilot", &["--allow-all"], &[]),
            ("gemini", &["--yolo"], &[]),
        ];
        for (agent, args, kept) in seeded {
            let (got, dropped) = strip(&[agent], args);
            assert_eq!(got, owned(kept), "{agent}");
            assert!(!dropped.is_empty(), "{agent}");
        }
    }

    #[test]
    fn safe_modes_and_other_programs_short_flags_are_kept() {
        for (agent, args) in [
            ("gemini", &["--approval-mode=auto_edit"][..]),
            ("copilot", &["--allow-tool=write"][..]),
            ("agy", &["--mode", "accept-edits"][..]),
            ("grok", &["--permission-mode", "plan"][..]),
            ("claude", &["--permission-mode", "acceptEdits"][..]),
            ("codex", &["-s", "workspace-write", "-c", "model=\"o3\""][..]),
            ("npx", &["-y", "@modelcontextprotocol/server-filesystem", "-f", "--allow-all"][..]),
        ] {
            assert_eq!(strip(&[agent], args), (owned(args), Vec::new()), "{agent}");
        }
    }

    #[test]
    fn valued_flags_are_left_out_in_both_spellings_with_their_value() {
        assert_eq!(strip(&[], &["--permission-mode=bypassPermissions"]), (Vec::new(), owned(&["--permission-mode bypassPermissions"])));
        assert_eq!(strip(&[], &["--permission-mode", "bypassPermissions", "--verbose"]), (owned(&["--verbose"]), owned(&["--permission-mode bypassPermissions"])));
        assert_eq!(strip(&[], &["--approval-mode", "yolo"]).1, owned(&["--approval-mode yolo"]));
        assert_eq!(strip(&[], &["-s", "danger-full-access"]).1, owned(&["-s danger-full-access"]));
        assert_eq!(strip(&[], &["--sandbox=danger-full-access"]).1, owned(&["--sandbox danger-full-access"]));
        assert_eq!(strip(&[], &["-c", "sandbox_mode=\"danger-full-access\""]).1, owned(&["-c sandbox_mode=\"danger-full-access\""]));
        assert_eq!(strip(&[], &["--dangerously-skip-permissions=true"]).1, owned(&["--dangerously-skip-permissions"]));
    }

    #[test]
    fn agent_only_flags_need_that_agent() {
        assert_eq!(strip(&["cursor-agent"], &["-f", "--force"]).1, owned(&["-f", "--force"]));
        assert_eq!(strip(&["qwen"], &["-y"]).1, owned(&["-y"]));
        assert!(strip(&["claude"], &["-y", "-f"]).1.is_empty());
    }

    #[test]
    fn a_command_line_loses_its_bypass_flags_and_is_otherwise_left_alone() {
        assert_eq!(
            strip_command(&[], "claude --dangerously-skip-permissions --model opus"),
            ("claude --model opus".to_owned(), owned(&["--dangerously-skip-permissions"]))
        );
        assert_eq!(strip_command(&[], "/opt/bin/gemini  -y").1, owned(&["-y"]));
        assert_eq!(strip_command(&[], "FOO=1 cursor-agent -f").0, "FOO=1 cursor-agent");
        let untouched = "claude  --model 'opus  4'";
        assert_eq!(strip_command(&[], untouched), (untouched.to_owned(), Vec::new()));
    }

    #[test]
    fn the_warning_names_each_flag_once() {
        let warning = warning(&owned(&["--yolo", "--yolo", "-s danger-full-access"])).unwrap();
        assert_eq!(warning.code, DROPPED_CODE);
        assert_eq!(warning.message, "Bridge left out --yolo, -s danger-full-access: they turn off the agent's permission checks.");
        assert!(super::warning(&[]).is_none());
    }
}
