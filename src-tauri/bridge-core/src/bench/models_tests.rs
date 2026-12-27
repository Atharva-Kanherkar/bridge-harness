use super::super::fixtures::{installed, task};
use super::*;

fn model(harness: &str, model: &str) -> BenchModel {
    BenchModel { harness: harness.into(), model: model.into() }
}

#[test]
fn families_come_from_the_model_then_the_harness() {
    for (harness, id, expected) in [
        ("claude", "claude-opus-5-5", Some("anthropic")),
        ("claude", "default", Some("anthropic")),
        ("opencode", "anthropic/claude-sonnet-5-5", Some("anthropic")),
        ("opencode", "openrouter/openai/gpt-5.1", Some("openai")),
        ("codex", "o3", Some("openai")),
        ("codex", "gpt-5.1-codex", Some("openai")),
        ("codex", "whatever", Some("openai")),
        ("opencode", "opencode/glm-5", Some("zhipu")),
        ("opencode", "zai/glm5.1", Some("zhipu")),
        ("opencode", "opencode/qwen3-coder", Some("alibaba")),
        ("opencode", "moonshotai/kimi-k3", Some("moonshot")),
        ("opencode", "groq/llama-4", Some("meta")),
        ("opencode", "google/gemini-3-pro", Some("google")),
        ("opencode", "lmstudio/mystery", None),
        // A word that only starts like a family is not one.
        ("opencode", "x/metaphor-1", None),
    ] {
        assert_eq!(family(&model(harness, id)), expected, "{harness} {id}");
    }
}

#[test]
fn a_judge_is_never_of_the_models_family_or_of_an_unknown_one() {
    let all = [installed("claude", "claude-opus-5-5"), installed("codex", "gpt-5.1-codex"), installed("opencode", "anthropic/claude-sonnet-5-5")];
    let pick = |descriptors: &[AdapterDescriptor], harness: &str, id: &str| pick_judge(descriptors, &model(harness, id)).map(|judge| judge.harness);
    assert_eq!(pick(&all, "codex", "gpt-5.1"), Some("claude".into()));
    assert_eq!(pick(&all, "claude", "claude-haiku-5-5"), Some("codex".into()));
    assert_eq!(pick(&all[2..], "claude", "claude-haiku-5-5"), None, "a gateway to the same family is the same family");
    assert_eq!(pick(&all[2..], "codex", "gpt-5.1"), Some("opencode".into()));
    assert_eq!(pick(&all, "opencode", "lmstudio/mystery"), None);
    let mut signed_out = all.clone();
    signed_out[1].available = false;
    assert_eq!(pick(&signed_out, "claude", "claude-haiku-5-5"), None);
    for (available, compatible) in [(false, true), (true, false)] {
        let mut withdrawn = [installed("claude", "claude-opus-5-5")];
        let option = &mut withdrawn[0].models[0];
        (option.available, option.compatible) = (available, compatible);
        assert_eq!(pick(&withdrawn, "codex", "gpt-5.1"), None, "a default the harness cannot run judges nothing");
    }
}

#[test]
fn a_chat_without_usage_counts_as_the_median() {
    let pricing = Pricing::bundled_only();
    let opus = model("claude", "claude-opus-5-5");
    let with = |input: Option<u64>, wall: Option<u64>| Task {
        original_usage: input.map(|input| OriginalUsage { input, ..OriginalUsage::default() }),
        original_wall_ms: wall,
        ..task("t", "s")
    };
    let known = estimate(&[with(Some(100), Some(10)), with(Some(300), Some(30)), with(Some(200), Some(20))], &opus, None, &pricing);
    assert_eq!((known.tokens, known.wall_ms, known.guessed_tasks), (600, 60, 0));
    let mixed = estimate(&[with(Some(100), None), with(None, Some(30)), with(Some(300), Some(50)), with(Some(200), Some(40))], &opus, None, &pricing);
    assert_eq!((mixed.tokens, mixed.wall_ms, mixed.guessed_tasks), (800, 160, 1));
    assert!(mixed.cost_microusd.unwrap() > known.cost_microusd.unwrap());
    let nothing = estimate(&[with(None, None)], &opus, None, &pricing);
    assert_eq!((nothing.tokens, nothing.cost_microusd, nothing.guessed_tasks), (0, None, 1), "unknown is not free");
    assert_eq!(estimate(&[with(Some(1), None)], &model("opencode", "lmstudio/mystery"), None, &pricing).cost_microusd, None);
    assert_eq!(estimate(&[with(Some(0), None)], &opus, None, &pricing).guessed_tasks, 1, "a chat that used nothing recorded nothing");
    assert_eq!(median(vec![5, 1, 4, 2, 3]), Some(3));
}

#[test]
fn every_kind_of_token_is_paid_for() {
    let none = OriginalUsage::default();
    for usage in [
        OriginalUsage { input: 1_000_000, ..none },
        OriginalUsage { cache_read: 1_000_000, ..none },
        OriginalUsage { cache_write: 1_000_000, ..none },
        OriginalUsage { output: 1_000_000, ..none },
    ] {
        let one = Task { original_usage: Some(usage), ..task("t", "s") };
        let estimate = estimate(&[one], &model("claude", "claude-opus-5-5"), None, &Pricing::bundled_only());
        assert!(estimate.cost_microusd.unwrap() > 0, "{usage:?}");
    }
}

#[test]
fn a_model_without_a_price_needs_a_harness_that_reports_its_own() {
    let pricing = Pricing::bundled_only();
    assert!(require_price(&pricing, &model("codex", "gpt-nobody-knows")).is_err());
    assert!(require_price(&pricing, &model("opencode", "lmstudio/mystery")).is_ok());
    assert!(require_price(&pricing, &model("codex", "gpt-5.1-codex")).is_ok());
}
