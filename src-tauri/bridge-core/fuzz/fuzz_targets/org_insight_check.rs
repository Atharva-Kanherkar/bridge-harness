//! The organization insight check on raw bytes: a digest, a zero byte, then
//! the report a model wrote. Whatever arrives, the check never panics; a
//! report it accepts checks the same again; a report it passes names only
//! figures and `Person N` labels the digest holds and no email; and a figure
//! the digest lacks, added to a passing report, is always refused.
#![no_main]

use bridge_core::org_insights::{check_report, has_email, judge_report, labels_in, numbers_in};
use libfuzzer_sys::fuzz_target;

const PLANTED: &str = "987654321";

fuzz_target!(|data: &[u8]| {
    let (digest, report) = match data.iter().position(|&byte| byte == 0) {
        Some(at) => (&data[..at], &data[at + 1..]),
        None => (data, &[][..]),
    };
    let digest = String::from_utf8_lossy(digest);
    let labels = labels_in(&digest);
    std::hint::black_box((numbers_in(&digest), has_email(&digest)));
    let Ok(raw) = serde_json::from_slice::<serde_json::Value>(report) else {
        return;
    };
    let Ok(checked) = check_report(&raw) else {
        return;
    };
    let again = serde_json::to_value(&checked).expect("a checked report serializes");
    assert_eq!(check_report(&again).as_ref(), Ok(&checked), "the check is not idempotent");

    let verdict = judge_report(&checked, &digest, &labels);
    assert_eq!(verdict.ok, verdict.reason.is_none(), "ok and reason disagree");
    let allowed = numbers_in(&digest);
    let strings = report_text(&checked);
    if verdict.ok {
        for text in &strings {
            assert!(numbers_in(text).iter().all(|number| allowed.contains(number)), "passed a figure the digest lacks: {text:?}");
            assert!(labels_in(text).iter().all(|label| labels.contains(label)), "passed an unknown person: {text:?}");
            assert!(!has_email(text), "passed an email: {text:?}");
        }
    } else {
        assert!(
            !verdict.numbers.is_empty() || !verdict.people.is_empty() || verdict.emails || !verdict.targets.is_empty(),
            "refused with nothing named"
        );
    }

    if !allowed.iter().any(|number| number == PLANTED) {
        let mut planted = checked.clone();
        planted.summary = format!("{} Spend was {PLANTED} dollars.", planted.summary);
        let verdict = judge_report(&planted, &digest, &labels);
        assert!(!verdict.ok, "a made-up figure passed");
        assert!(verdict.numbers.iter().any(|number| number == PLANTED), "the made-up figure is not named: {:?}", verdict.numbers);
    }
});

fn report_text(report: &bridge_protocol::messages::OrgInsightReport) -> Vec<String> {
    let mut out = vec![report.headline.clone(), report.summary.clone()];
    for item in &report.highlights {
        out.extend([item.title.clone(), item.detail.clone()]);
    }
    for item in &report.risks {
        out.extend([item.title.clone(), item.detail.clone()]);
    }
    for item in &report.recommendations {
        out.extend([item.title.clone(), item.why.clone(), item.action.clone(), item.target.clone()]);
    }
    out
}
