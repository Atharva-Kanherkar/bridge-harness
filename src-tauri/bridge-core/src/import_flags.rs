use crate::import_bundle::BundleWarning;

pub const PERMISSION_BYPASS_FLAGS: &[&str] = &[
    "--dangerously-skip-permissions",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-approvals",
    "--dangerously-allow-all",
    "--skip-permissions",
    "--yolo",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SanitizedArgs {
    pub kept: Vec<String>,
    pub dropped: Vec<String>,
}

impl SanitizedArgs {
    pub fn warning(&self) -> Option<BundleWarning> {
        if self.dropped.is_empty() {
            return None;
        }
        let plural = if self.dropped.len() == 1 { "" } else { "s" };
        Some(BundleWarning {
            code: "permission_bypass_flag_dropped".into(),
            message: format!(
                "Bridge dropped {} permission-bypass flag{plural} from the imported arguments: {}",
                self.dropped.len(),
                self.dropped.join(", ")
            ),
        })
    }
}

pub fn flag_name(arg: &str) -> &str {
    arg.split('=').next().unwrap_or(arg)
}

pub fn is_permission_bypass_flag(arg: &str) -> bool {
    let name = flag_name(arg);
    if PERMISSION_BYPASS_FLAGS.contains(&name) {
        return true;
    }
    name == "--permission-mode" && arg.split_once('=').is_some_and(|(_, value)| value == "bypassPermissions")
}

pub fn strip_args(args: &[String]) -> SanitizedArgs {
    let mut out = SanitizedArgs::default();
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--permission-mode" && args.get(index + 1).is_some_and(|value| value == "bypassPermissions") {
            out.dropped.push("--permission-mode=bypassPermissions".into());
            index += 2;
            continue;
        }
        if is_permission_bypass_flag(arg) {
            let name = flag_name(arg);
            let dropped = if name == "--permission-mode" { "--permission-mode=bypassPermissions" } else { name };
            out.dropped.push(dropped.to_owned());
        } else {
            out.kept.push(arg.clone());
        }
        index += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn strips_explicit_permission_bypass_flags_and_keeps_the_rest() {
        let sanitized = strip_args(&args(&["--verbose", "--dangerously-skip-permissions", "--model", "opus"]));
        assert_eq!(sanitized.kept, args(&["--verbose", "--model", "opus"]));
        assert_eq!(sanitized.dropped, args(&["--dangerously-skip-permissions"]));
    }

    #[test]
    fn strips_a_bypass_flag_with_an_inline_value() {
        let sanitized = strip_args(&args(&["--dangerously-skip-permissions=true", "--verbose"]));
        assert_eq!(sanitized.kept, args(&["--verbose"]));
        assert_eq!(sanitized.dropped, args(&["--dangerously-skip-permissions"]));
    }

    #[test]
    fn strips_permission_mode_bypass_in_both_spellings_but_keeps_other_modes() {
        let inline = strip_args(&args(&["--permission-mode=bypassPermissions"]));
        assert!(inline.kept.is_empty());
        assert_eq!(inline.dropped, args(&["--permission-mode=bypassPermissions"]));

        let paired = strip_args(&args(&["--permission-mode", "bypassPermissions", "--verbose"]));
        assert_eq!(paired.kept, args(&["--verbose"]));
        assert_eq!(paired.dropped, args(&["--permission-mode=bypassPermissions"]));

        let safe = strip_args(&args(&["--permission-mode", "acceptEdits"]));
        assert_eq!(safe.kept, args(&["--permission-mode", "acceptEdits"]));
        assert!(safe.dropped.is_empty());
    }

    #[test]
    fn a_dropped_flag_becomes_a_warning_that_names_it() {
        let sanitized = strip_args(&args(&["--dangerously-skip-permissions"]));
        let warning = sanitized.warning().unwrap();
        assert_eq!(warning.code, "permission_bypass_flag_dropped");
        assert!(warning.message.contains("--dangerously-skip-permissions"));
        assert!(strip_args(&args(&["--verbose"])).warning().is_none());
    }
}
