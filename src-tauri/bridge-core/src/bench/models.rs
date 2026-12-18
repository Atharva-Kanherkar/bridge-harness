//! Which model family is which, who judges whom, and what a run will cost.

use bridge_protocol::messages::{BenchEstimate, BenchModel};

use super::session::ISOLATED;
use super::store::{OriginalUsage, Task};
use crate::model::AdapterDescriptor;
use crate::usage_pricing::{cost_microusd, Pricing};
use crate::analytics::TokenUsage;
use crate::BridgeError;

/// Words in a model id that name who made it.
const FAMILIES: [(&str, &[&str]); 12] = [
    ("anthropic", &["claude", "anthropic", "opus", "sonnet", "haiku", "fable"]),
    ("openai", &["gpt", "openai", "codex", "o1", "o3", "o4"]),
    ("google", &["gemini", "gemma", "google"]),
    ("xai", &["grok", "xai"]),
    ("zhipu", &["glm", "zai", "zhipu"]),
    ("deepseek", &["deepseek"]),
    ("alibaba", &["qwen", "alibaba"]),
    ("moonshot", &["kimi", "moonshot", "moonshotai"]),
    ("minimax", &["minimax"]),
    ("mistral", &["mistral", "devstral", "codestral", "magistral"]),
    ("meta", &["llama", "meta"]),
    ("nvidia", &["nemotron", "nvidia"]),
];

/// The family a model belongs to. The model's own name decides, because a
/// gateway serves everyone's models; the harness decides when it says nothing.
/// `None` when neither does: an unknown model is never taken for independent.
pub fn family(model: &BenchModel) -> Option<&'static str> {
    let id = model.model.to_lowercase();
    let name = id.rsplit('/').next().unwrap_or(&id);
    let by_words = |text: &str| {
        let words: Vec<&str> = text.split(|character: char| !character.is_ascii_alphanumeric()).collect();
        FAMILIES.iter().find_map(|(family, names)| {
            let known = |word: &&str| {
                names.iter().any(|name| match word.strip_prefix(name) {
                    // `gpt5`, `qwen3` and `o3` are the name and a version.
                    Some(rest) => rest.chars().all(|character| character.is_ascii_digit()),
                    None => false,
                })
            };
            words.iter().any(known).then_some(*family)
        })
    };
    by_words(name).or_else(|| by_words(&id)).or(match model.harness.as_str() {
        "claude" => Some("anthropic"),
        "codex" => Some("openai"),
        _ => None,
    })
}

/// Whether `judge` may judge `model`.
pub fn independent(judge: &BenchModel, model: &BenchModel) -> bool {
    matches!((family(judge), family(model)), (Some(judge), Some(model)) if judge != model)
}

/// Who judges `model`: the first signed-in harness whose default model is of
/// another family, always in the same order, so two runs of the same model
/// get the same judge and compare.
pub fn pick_judge(descriptors: &[AdapterDescriptor], model: &BenchModel) -> Option<BenchModel> {
    ISOLATED.iter().find_map(|harness| {
        let descriptor = descriptors.iter().find(|descriptor| descriptor.id == *harness && descriptor.available)?;
        let usable = |id: &str| descriptor.models.iter().any(|option| option.id == id && option.available && option.compatible);
        let preferred = descriptor.default_model.iter().chain(descriptor.models.iter().filter(|option| option.default_for_tier).map(|option| &option.id));
        preferred
            .filter(|id| usable(id))
            .map(|id| BenchModel { harness: (*harness).to_owned(), model: id.clone() })
            .find(|judge| independent(judge, model))
    })
}

/// Whether a model id names one model. `sonnet` is whatever is newest today,
/// so two runs judged by it may have had different judges.
pub fn is_exact(model: &BenchModel) -> bool {
    model.model.chars().any(|character| character.is_ascii_digit())
}

/// Whether a harness says what it spent by itself, so a model with no list
/// price still stops at its budget.
fn reports_cost(harness: &str) -> bool {
    matches!(harness, "claude" | "opencode")
}

pub fn require_price(pricing: &Pricing, model: &BenchModel) -> Result<(), BridgeError> {
    if pricing.lookup_rate(&model.model).is_some() || reports_cost(&model.harness) {
        return Ok(());
    }
    Err(BridgeError::Invalid(format!("Bridge has no price for {}, so it cannot keep the run inside a budget.", model.model)))
}

fn median<T: Copy + Ord>(mut values: Vec<T>) -> Option<T> {
    values.sort_unstable();
    values.get(values.len() / 2).copied()
}

/// What replaying `tasks` on `model` will likely take: what the chats took,
/// priced as `model`. A chat that recorded nothing counts as the median of
/// those that did.
pub fn estimate(tasks: &[Task], model: &BenchModel, judge: Option<BenchModel>, pricing: &Pricing) -> BenchEstimate {
    let tokens = |usage: &OriginalUsage| TokenUsage {
        uncached_input_tokens: i64::try_from(usage.input).ok(),
        cache_read_tokens: i64::try_from(usage.cache_read).ok(),
        cache_write_tokens: i64::try_from(usage.cache_write).ok(),
        output_tokens: i64::try_from(usage.output).ok(),
        ..TokenUsage::default()
    };
    let rate = pricing.lookup_rate(&model.model);
    let cost = |usage: &OriginalUsage| rate.as_ref().map(|rate| cost_microusd(rate, &tokens(usage)).max(0) as u64);
    let known: Vec<&OriginalUsage> = tasks.iter().filter_map(|task| task.original_usage.as_ref()).filter(|usage| usage.total() > 0).collect();
    let missing = (tasks.len() - known.len()) as u64;
    let fill = |values: Vec<u64>| values.iter().sum::<u64>() + median(values).unwrap_or(0) * missing;
    let walls: Vec<u64> = tasks.iter().filter_map(|task| task.original_wall_ms).collect();
    let wall_missing = (tasks.len() - walls.len()) as u64;
    BenchEstimate {
        tokens: fill(known.iter().map(|usage| usage.total()).collect()),
        cost_microusd: (rate.is_some() && !known.is_empty()).then(|| fill(known.iter().filter_map(|usage| cost(usage)).collect())),
        wall_ms: walls.iter().sum::<u64>() + median(walls).unwrap_or(0) * wall_missing,
        guessed_tasks: missing as u32,
        judge,
    }
}

#[cfg(test)]
#[path = "models_tests.rs"]
mod tests;
