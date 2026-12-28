//! What a benchmark reads from models and commands, on raw bytes: no reply
//! panics the reader, an accept always has reasons, the simulated person never
//! speaks from nothing, a written test stays in the repository and rests on the
//! request, and no mix of evidence hides a failure.
#![no_main]

use bridge_core::bench::{grade, replay};
use bridge_core::bench::grade::{Measured, Ran};
use bridge_protocol::messages::{BenchTier, BenchTierStatus, BenchVerdict};
use libfuzzer_sys::fuzz_target;

fn ran(bits: u8) -> Ran {
    [Ran::Passed, Ran::Failed, Ran::NamesMissing, Ran::Blocked][usize::from(bits % 4)]
}

fuzz_target!(|data: &[u8]| {
    let Some((&originals, rest)) = data.split_first() else { return };
    let text = String::from_utf8_lossy(rest);

    if let Some((_, why)) = grade::read_judge(&text) {
        assert!(text.contains('{') && !why.trim().is_empty(), "a verdict came without reasons");
    }
    if let Some(replay::Next::Say(message)) = replay::read_person(&text, usize::from(originals)) {
        assert!(!message.trim().is_empty());
        assert!(message == replay::DECIDE || originals > 0, "the person said something nobody had said");
    }
    let asked = ["Please fix it: double(3)\n should be 6".to_owned(), "Add a test as well".to_owned()];
    if let Some(tests) = grade::read_search(&text, &asked) {
        assert!(tests.len() <= 5);
        for (at, test) in tests.iter().enumerate() {
            let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(plain(&test.quote).len() >= 8 && asked.iter().any(|message| plain(message).contains(&plain(&test.quote))), "words nobody wrote");
            assert!(std::path::Path::new(&test.path).components().all(|part| matches!(part, std::path::Component::Normal(_))), "{} leaves the repository", test.path);
            assert!(test.path.len() <= 200 && !test.path.contains(['\\', '\0', '\n']) && !test.path.split('/').any(|part| part.starts_with(['.', '-'])));
            assert_eq!(grade::hidden_files(std::slice::from_ref(&test.path)), [test.path.as_str()], "not a test file");
            assert!(test.text.chars().count() <= 20_000 && !test.text.trim().is_empty());
            assert!(tests[..at].iter().all(|other| other.path != test.path));
        }
    }
    if let Some(patch) = grade::readable_patch(rest) {
        assert!(patch.chars().count() <= 200_000);
    }
    let paths: Vec<String> = text.lines().take(50).map(str::to_owned).collect();
    let hidden = grade::hidden_files(&paths);
    assert!(hidden.iter().all(|path| paths.contains(path)), "a test file nobody changed");
    // Nothing exists under this root, so no line may become a command.
    assert!(grade::plan_tests(std::path::Path::new("/nonexistent-bench-root"), &paths).is_empty());

    // Two bits for each state of each command, a quarter of the commands a tier.
    let commands: Vec<Measured> = rest
        .iter()
        .take(12)
        .map(|byte| Measured {
            label: "node --test".into(),
            accepted: ran(*byte),
            unchanged: (byte & 64 != 0).then(|| ran(byte >> 2)),
            replay: (byte & 128 != 0).then(|| ran(byte >> 4)),
        })
        .collect();
    let quarter = commands.len().div_ceil(4).max(1);
    let tiers: Vec<_> = BenchTier::ALL
        .iter()
        .zip(commands.chunks(quarter))
        .map(|(tier, commands)| grade::weigh(*tier, commands))
        .collect();
    let (verdict, tier) = grade::decide(&tiers);
    let has = |status: BenchTierStatus| tiers.iter().any(|tier| tier.status == status);
    let found = tiers.iter().any(|tier| tier.tier == BenchTier::Proof && tier.status == BenchTierStatus::Failed);
    assert_eq!(verdict == BenchVerdict::Counterexample, found);
    assert_eq!(verdict == BenchVerdict::Unresolved, has(BenchTierStatus::Failed) && !found);
    if verdict == BenchVerdict::Resolved && tier == Some(BenchTier::Proof) {
        let told = |command: &Measured| command.accepted == Ran::Passed && command.unchanged == Some(Ran::Failed) && command.replay == Some(Ran::Passed);
        assert!(commands.chunks(quarter).nth(3).is_some_and(|commands| commands.iter().any(told)), "searched without evidence");
    }
    assert_eq!(verdict == BenchVerdict::Resolved, has(BenchTierStatus::Passed) && !has(BenchTierStatus::Failed));
    assert_eq!(tier.is_some(), verdict != BenchVerdict::InfraError);
});
