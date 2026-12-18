#![no_main]

use bridge_core::org_playbooks::{check_proposal, judge_proposal, Checked, ProposalContext};
use libfuzzer_sys::fuzz_target;

const URL_MARKS: [&str; 5] = ["http://", "https://", "ftp://", "file://", "www."];

fuzz_target!(|data: &[u8]| {
    let (context, proposal) = match data.iter().position(|&byte| byte == 0) {
        Some(at) => (&data[..at], &data[at + 1..]),
        None => (data, &[][..]),
    };
    let context: ProposalContext = serde_json::from_slice(context).unwrap_or_default();
    let Ok(raw) = serde_json::from_slice::<serde_json::Value>(proposal) else {
        return;
    };
    let Ok(checked) = check_proposal(&raw) else {
        return;
    };
    let Checked::Proposal(proposal) = checked else {
        return;
    };
    let again = serde_json::to_value(&proposal).expect("a checked proposal serializes");
    assert_eq!(check_proposal(&again), Ok(Checked::Proposal(proposal.clone())), "the check is not idempotent");

    if judge_proposal(&proposal, &context).is_some() {
        return;
    }
    assert!(proposal.evidence.iter().all(|label| context.evidence.contains(label)), "passed an unlisted evidence label");
    assert!(proposal.replaces.as_ref().is_none_or(|label| context.live.contains(label)), "passed an unlisted live rule");
    for text in [&proposal.title, &proposal.text, &proposal.reason].into_iter().chain(&proposal.path_globs) {
        let lower = text.to_lowercase();
        assert!(!URL_MARKS.iter().any(|mark| lower.contains(mark)), "passed a URL: {text:?}");
        for command in ["npm install", "pip install", "brew install", "cargo install"] {
            assert!(!(lower == command || lower.starts_with(&format!("{command} ")) || lower.contains(&format!(" {command} ")) || lower.ends_with(&format!(" {command}"))), "passed an install command: {text:?}");
        }
        for untrusted in &context.untrusted {
            let plain = untrusted.is_ascii() && untrusted.trim() == untrusted && untrusted.chars().count() >= 12 && !untrusted[..12].contains(char::is_whitespace);
            if plain {
                assert!(!lower.contains(&untrusted.to_lowercase()), "passed a copied untrusted string {untrusted:?}: {text:?}");
            }
        }
    }
});
