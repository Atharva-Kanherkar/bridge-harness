//! Which apps Everywhere may read, and what it may keep from them.
//!
//! The native layer applies the same lists before it reads a field (they ride
//! along in the settings snapshot as [`compiled`]), and core applies them again
//! on every call, because text arriving here was read from another app and
//! core is the only place that decides what reaches a model or the database.
//!
//! Order matters and is fixed: a secure field, a password manager and a
//! private window are skipped whatever the settings say; then an explicit rule;
//! then the built-in "off by default" category; then the default.

use bridge_protocol::messages::{
    EverywhereAccess, EverywhereAccessReason, EverywhereCaptureLevel, EverywhereEffectiveAccess,
    EverywherePolicy, EverywhereSettings,
};

/// Bridge's own bundle identifier. Its windows are off by default: the
/// composer has its own typeahead, and Settings is no place for one.
pub const BRIDGE_BUNDLE_ID: &str = "dev.bridge.deck";

/// The practice field in Bridge's own window (Settings → Everywhere → Open
/// practice field). It is always suggested in while Everywhere is on, and
/// nothing typed there is remembered: it is not work.
pub const PRACTICE_BUNDLE_ID: &str = "dev.bridge.deck.practice";

/// Password managers and the system keychain. Never read, and no setting can
/// change that: a rule naming one of these is refused when it is saved.
pub const HARD_SKIPPED_BUNDLES: &[&str] = &[
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.agilebits.onepassword-osx",
    "com.agilebits.onepassword4",
    "com.bitwarden.desktop",
    "com.dashlane.dashlanephonefinal",
    "com.dashlane.Dashlane",
    "com.lastpass.LastPass",
    "com.lastpass.lastpassmacdesktop",
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    "org.keepassxc.keepassxc",
    "com.keepersecurity.keepermac",
    "com.callpod.keepermac.lite",
    "com.nordpass.macos.NordPass",
    "in.sinew.Enpass-Desktop",
    "com.proton.pass",
    "me.proton.pass.electron",
];

/// Terminals, code editors and Bridge: Tab already means something there, so
/// these are off until the person turns one on.
pub const DEFAULT_OFF_BUNDLES: &[&str] = &[
    BRIDGE_BUNDLE_ID,
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "dev.warp.Warp-Stable",
    "dev.warp.Warp",
    "net.kovidgoyal.kitty",
    "io.alacritty",
    "org.alacritty",
    "com.github.wez.wezterm",
    "co.zeit.hyper",
    "com.mitchellh.ghostty",
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    "com.vscodium",
    "com.todesktop.230313mzl4w4u92",
    "com.exafunction.windsurf",
    "dev.zed.Zed",
    "dev.zed.Zed-Preview",
    "com.sublimetext.4",
    "com.sublimetext.3",
    "com.apple.dt.Xcode",
    "com.panic.Nova",
    "com.barebones.bbedit",
    "org.vim.MacVim",
    "com.neovide.neovide",
    "com.qvacua.VimR",
];

/// Bundle id prefixes in the same category.
pub const DEFAULT_OFF_PREFIXES: &[&str] = &["com.jetbrains.", "com.google.android.studio"];

/// Lowercase window-title fragments that mark a private or incognito window.
pub const PRIVATE_WINDOW_PATTERNS: &[&str] = &[
    "private browsing",
    "incognito",
    "inprivate",
    "private window",
    "(private)",
    "— private",
    "- private",
];

/// Accessibility roles and subroles of a password field.
const SECURE_ROLES: &[&str] = &["AXSecureTextField"];

/// The policy the native layer mirrors.
pub fn compiled() -> EverywherePolicy {
    EverywherePolicy {
        hard_skipped_bundles: HARD_SKIPPED_BUNDLES.iter().map(|id| (*id).to_owned()).collect(),
        default_off_bundles: DEFAULT_OFF_BUNDLES.iter().map(|id| (*id).to_owned()).collect(),
        default_off_prefixes: DEFAULT_OFF_PREFIXES.iter().map(|id| (*id).to_owned()).collect(),
        private_window_patterns: PRIVATE_WINDOW_PATTERNS.iter().map(|id| (*id).to_owned()).collect(),
    }
}

pub fn is_hard_skipped(bundle_id: &str) -> bool {
    HARD_SKIPPED_BUNDLES.iter().any(|id| id.eq_ignore_ascii_case(bundle_id.trim()))
}

pub fn is_default_off(bundle_id: &str) -> Option<EverywhereAccessReason> {
    let bundle = bundle_id.trim();
    if bundle.eq_ignore_ascii_case(BRIDGE_BUNDLE_ID) {
        return Some(EverywhereAccessReason::Bridge);
    }
    let listed = DEFAULT_OFF_BUNDLES.iter().any(|id| id.eq_ignore_ascii_case(bundle));
    let prefixed = DEFAULT_OFF_PREFIXES
        .iter()
        .any(|prefix| bundle.to_ascii_lowercase().starts_with(&prefix.to_ascii_lowercase()));
    (listed || prefixed).then_some(EverywhereAccessReason::CodeOrTerminal)
}

pub fn is_private_window(window_title: &str) -> bool {
    let title = window_title.to_lowercase();
    PRIVATE_WINDOW_PATTERNS.iter().any(|pattern| title.contains(pattern))
}

pub fn is_practice(bundle_id: &str) -> bool {
    bundle_id.trim().eq_ignore_ascii_case(PRACTICE_BUNDLE_ID)
}

pub fn is_secure_field(role: &str, subrole: Option<&str>) -> bool {
    SECURE_ROLES.iter().any(|secure| *secure == role.trim() || subrole.is_some_and(|sub| *secure == sub.trim()))
}

/// The access an app has, and why. `role` and `subrole` are the focused
/// element's, or empty when the question is about the app as a whole.
pub fn effective_access(
    settings: &EverywhereSettings,
    bundle_id: &str,
    window_title: &str,
    role: &str,
    subrole: Option<&str>,
) -> (EverywhereEffectiveAccess, EverywhereAccessReason) {
    if is_secure_field(role, subrole) {
        return (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::SecureField);
    }
    if is_practice(bundle_id) {
        return (EverywhereEffectiveAccess::Suggest, EverywhereAccessReason::Default);
    }
    if is_hard_skipped(bundle_id) {
        return (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PasswordManager);
    }
    if is_private_window(window_title) {
        return (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PrivateWindow);
    }
    if let Some(rule) = settings.apps.iter().find(|rule| rule.bundle_id.trim().eq_ignore_ascii_case(bundle_id.trim())) {
        return (lift(rule.access), EverywhereAccessReason::Rule);
    }
    if let Some(reason) = is_default_off(bundle_id) {
        return (EverywhereEffectiveAccess::Off, reason);
    }
    (lift(settings.default_access), EverywhereAccessReason::Default)
}

fn lift(access: EverywhereAccess) -> EverywhereEffectiveAccess {
    match access {
        EverywhereAccess::Off => EverywhereEffectiveAccess::Off,
        EverywhereAccess::Suggest => EverywhereEffectiveAccess::Suggest,
        EverywhereAccess::Remember => EverywhereEffectiveAccess::Remember,
    }
}

/// May Everywhere read this app at all (suggest, Ask, titles)?
pub fn may_read(access: EverywhereEffectiveAccess) -> bool {
    matches!(access, EverywhereEffectiveAccess::Suggest | EverywhereEffectiveAccess::Remember)
}

/// May text from this app be kept in the local database: activity text,
/// suggestion previews and writing samples. Titles follow [`may_read`].
pub fn remembers_text(level: EverywhereCaptureLevel, access: EverywhereEffectiveAccess) -> bool {
    match level {
        EverywhereCaptureLevel::Titles => false,
        EverywhereCaptureLevel::Shared => access == EverywhereEffectiveAccess::Remember,
        EverywhereCaptureLevel::Everything => may_read(access),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::everywhere::settings::default_settings;
    use bridge_protocol::messages::EverywhereAppRule;

    fn rule(bundle: &str, access: EverywhereAccess) -> EverywhereAppRule {
        EverywhereAppRule { bundle_id: bundle.into(), name: bundle.into(), access }
    }

    #[test]
    fn secure_fields_password_managers_and_private_windows_are_always_skipped() {
        let mut settings = default_settings();
        settings.default_access = EverywhereAccess::Remember;
        // A rule cannot reach past a secure field or a private window either.
        settings.apps = vec![rule("com.google.Chrome", EverywhereAccess::Remember)];
        assert_eq!(
            effective_access(&settings, "com.apple.mail", "Inbox", "AXSecureTextField", None),
            (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::SecureField)
        );
        assert_eq!(
            effective_access(&settings, "com.apple.Safari", "Login", "AXTextField", Some("AXSecureTextField")),
            (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::SecureField)
        );
        assert_eq!(
            effective_access(&settings, "com.1password.1password", "Vault", "AXTextField", None),
            (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PasswordManager)
        );
        assert_eq!(
            effective_access(&settings, "COM.BITWARDEN.DESKTOP", "", "", None).0,
            EverywhereEffectiveAccess::Skip,
            "bundle ids compare without case"
        );
        assert_eq!(
            effective_access(&settings, "com.google.Chrome", "New Incognito Tab - Google Chrome", "AXTextField", None),
            (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PrivateWindow)
        );
        assert_eq!(
            effective_access(&settings, "com.apple.Safari", "Docs — Private", "AXTextField", None).0,
            EverywhereEffectiveAccess::Skip
        );
        assert_eq!(
            effective_access(&settings, "com.google.Chrome", "Docs - Google Chrome", "AXTextField", None),
            (EverywhereEffectiveAccess::Remember, EverywhereAccessReason::Rule)
        );
    }

    #[test]
    fn terminals_editors_and_bridge_default_off_but_rules_can_enable_them() {
        let mut settings = default_settings();
        for (bundle, reason) in [
            ("com.apple.Terminal", EverywhereAccessReason::CodeOrTerminal),
            ("com.microsoft.VSCode", EverywhereAccessReason::CodeOrTerminal),
            ("com.jetbrains.intellij", EverywhereAccessReason::CodeOrTerminal),
            ("dev.bridge.deck", EverywhereAccessReason::Bridge),
        ] {
            assert_eq!(effective_access(&settings, bundle, "x", "AXTextArea", None), (EverywhereEffectiveAccess::Off, reason), "{bundle}");
        }
        assert_eq!(
            effective_access(&settings, "com.apple.mail", "Inbox", "AXTextArea", None),
            (EverywhereEffectiveAccess::Suggest, EverywhereAccessReason::Default)
        );
        settings.apps = vec![rule("com.apple.Terminal", EverywhereAccess::Suggest), rule("com.apple.mail", EverywhereAccess::Off)];
        assert_eq!(
            effective_access(&settings, "com.apple.Terminal", "x", "AXTextArea", None),
            (EverywhereEffectiveAccess::Suggest, EverywhereAccessReason::Rule)
        );
        assert_eq!(
            effective_access(&settings, "com.apple.mail", "Inbox", "AXTextArea", None),
            (EverywhereEffectiveAccess::Off, EverywhereAccessReason::Rule)
        );
        settings.default_access = EverywhereAccess::Off;
        assert_eq!(effective_access(&settings, "com.tinyspeck.slackmacgap", "general", "AXTextArea", None).0, EverywhereEffectiveAccess::Off);
    }

    #[test]
    fn rules_cannot_enable_hard_skipped_apps() {
        let mut settings = default_settings();
        settings.apps = vec![rule("com.1password.1password", EverywhereAccess::Remember)];
        assert_eq!(
            effective_access(&settings, "com.1password.1password", "Vault", "AXTextField", None),
            (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PasswordManager)
        );
        // Saving it is refused outright (see `settings::validate`).
        assert!(crate::everywhere::settings::validate(&settings).is_err());
    }

    #[test]
    fn capture_level_decides_what_text_is_remembered() {
        use EverywhereCaptureLevel::*;
        use EverywhereEffectiveAccess as A;
        for access in [A::Skip, A::Off, A::Suggest, A::Remember] {
            assert!(!remembers_text(Titles, access), "titles never keep text");
        }
        assert!(remembers_text(Shared, A::Remember));
        assert!(!remembers_text(Shared, A::Suggest));
        assert!(!remembers_text(Shared, A::Off));
        assert!(remembers_text(Everything, A::Suggest));
        assert!(remembers_text(Everything, A::Remember));
        assert!(!remembers_text(Everything, A::Off));
        assert!(!remembers_text(Everything, A::Skip));
        assert!(may_read(A::Suggest) && may_read(A::Remember) && !may_read(A::Off) && !may_read(A::Skip));
    }

    #[test]
    fn the_compiled_policy_carries_every_list() {
        let policy = compiled();
        assert!(policy.hard_skipped_bundles.iter().any(|id| id == "com.apple.Passwords"));
        assert!(policy.default_off_bundles.iter().any(|id| id == BRIDGE_BUNDLE_ID));
        assert_eq!(policy.default_off_prefixes, vec!["com.jetbrains.", "com.google.android.studio"]);
        assert!(policy.private_window_patterns.iter().all(|pattern| pattern == &pattern.to_lowercase()));
        assert!(!is_private_window("Privacy policy - Notion"), "a word that merely starts like private is not a private window");
        assert!(!is_secure_field("AXTextArea", None));
    }

    /// The native layer decides from the same fixture before it reads a
    /// field (scripts/test-everywhere-native.sh); both sides must agree.
    #[test]
    fn the_native_policy_fixture_matches_core() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../bridge-protocol/tests/fixtures/everywhere-policy.json")).unwrap();
        assert_eq!(fixture["policy"], serde_json::to_value(compiled()).unwrap(), "regenerate the fixture's policy from compiled()");
        let settings: EverywhereSettings = serde_json::from_value(fixture["settings"].clone()).unwrap();
        let cases = fixture["cases"].as_array().unwrap();
        assert!(cases.len() >= 12);
        for case in cases {
            let text = |key: &str| case[key].as_str().unwrap_or_default().to_owned();
            let (access, _) =
                effective_access(&settings, &text("bundleId"), &text("windowTitle"), &text("role"), case["subrole"].as_str());
            assert_eq!(serde_json::to_value(access).unwrap(), case["access"], "{}", case["why"]);
        }
        assert!(is_practice(" DEV.BRIDGE.DECK.PRACTICE "));
        assert!(!is_practice(BRIDGE_BUNDLE_ID));
    }
}
