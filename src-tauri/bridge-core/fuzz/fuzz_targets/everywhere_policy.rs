//! Everywhere's app access on arbitrary bundle ids, window titles, roles and
//! rules: password fields, password managers and private windows are never
//! read whatever the rules say, the practice field is always readable, a
//! rule matches regardless of case and padding, and text is only kept from
//! apps that may be read.
#![no_main]

use bridge_core::everywhere::{policy, settings};
use bridge_protocol::messages::{
    EverywhereAccess, EverywhereAccessReason, EverywhereAppRule, EverywhereCaptureLevel, EverywhereEffectiveAccess,
};
use libfuzzer_sys::fuzz_target;

const ACCESS: [EverywhereAccess; 3] = [EverywhereAccess::Off, EverywhereAccess::Suggest, EverywhereAccess::Remember];
const LEVELS: [EverywhereCaptureLevel; 3] =
    [EverywhereCaptureLevel::Titles, EverywhereCaptureLevel::Shared, EverywhereCaptureLevel::Everything];
/// Bundles the policy names, so the fuzzer reaches every branch.
const KNOWN: [&str; 6] = [
    "com.1password.1password",
    policy::PRACTICE_BUNDLE_ID,
    "dev.bridge.deck",
    "com.apple.Terminal",
    "com.jetbrains.intellij",
    "com.apple.mail",
];

/// Case and padding a person or the system might give the same bundle.
fn disguise(bundle: &str, flags: u8) -> String {
    let cased = match flags % 3 {
        0 => bundle.to_owned(),
        1 => bundle.to_ascii_uppercase(),
        _ => bundle.to_ascii_lowercase(),
    };
    if flags & 0x10 != 0 { format!("  {cased}\t") } else { cased }
}

fuzz_target!(|data: &[u8]| {
    let [a, b, c, d, rest @ ..] = data else { return };
    let (a, b, c, d) = (*a, *b, *c, *d);
    let text = String::from_utf8_lossy(rest);
    let mut parts = text.split('\0');
    let mut field = || parts.next().unwrap_or_default().to_owned();
    let (raw_bundle, title, role, subrole, rule_bundle) = (field(), field(), field(), field(), field());
    let bundle = if a & 0x80 != 0 { disguise(KNOWN[usize::from(a) % KNOWN.len()], b) } else { raw_bundle };
    let subrole = (b & 0x40 != 0).then_some(subrole);

    let mut settings = settings::default_settings();
    settings.enabled = true;
    settings.default_access = ACCESS[usize::from(c) % 3];
    // A rule for this very app (in another case), or for whatever the bytes name.
    let rule_for = if d & 0x80 != 0 { disguise(&bundle, d >> 2) } else { rule_bundle };
    settings.apps.push(EverywhereAppRule { bundle_id: rule_for.clone(), name: "App".into(), access: ACCESS[usize::from(d) % 3] });

    let (access, reason) = policy::effective_access(&settings, &bundle, &title, &role, subrole.as_deref());

    if policy::is_secure_field(&role, subrole.as_deref()) {
        assert_eq!((access, reason), (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::SecureField));
    } else if policy::is_practice(&bundle) {
        assert_eq!(access, EverywhereEffectiveAccess::Suggest, "the practice field must stay readable");
    } else if policy::is_hard_skipped(&bundle) {
        assert_eq!((access, reason), (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PasswordManager));
    } else if policy::is_private_window(&title) {
        assert_eq!((access, reason), (EverywhereEffectiveAccess::Skip, EverywhereAccessReason::PrivateWindow));
    } else if rule_for.trim().eq_ignore_ascii_case(bundle.trim()) {
        assert_eq!(reason, EverywhereAccessReason::Rule, "a rule for {bundle:?} was missed as {rule_for:?}");
    }
    if access == EverywhereEffectiveAccess::Skip {
        assert!(matches!(
            reason,
            EverywhereAccessReason::SecureField | EverywhereAccessReason::PasswordManager | EverywhereAccessReason::PrivateWindow
        ));
    }
    // The same app asked in another case reads the same.
    let again = policy::effective_access(&settings, &bundle.to_ascii_uppercase(), &title, &role, subrole.as_deref());
    assert_eq!(again, (access, reason), "case changed the access of {bundle:?}");
    for level in LEVELS {
        let keeps = policy::remembers_text(level, access);
        assert!(!keeps || policy::may_read(access), "text kept from an app that may not be read");
        assert!(!(keeps && level == EverywhereCaptureLevel::Titles), "text kept at titles only");
    }
});
