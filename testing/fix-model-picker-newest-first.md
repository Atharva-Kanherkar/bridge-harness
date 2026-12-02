# fix/model-picker-newest-first: Test Contract

Issue: #1286. The model picker lists each harness's models alphabetically
inside capability tiers. It should list them newest first.

## Functional Behavior

The one sort in `bridge_core::model_catalog::normalize` decides the order for
every harness. After this change it orders models by:

1. Lifecycle: Stable and Unknown together, then Preview, then Deprecated.
   Unknown means the provider gave no lifecycle; Cursor and ACP harnesses
   mark every model but their default that way, so ranking it apart from
   Stable would split a family around the default.
2. Family, with the family holding the newest version first. A family's
   newest version is taken within its lifecycle group. Ties between families
   break on the family name, ascending.
3. Version, descending. A label with no version goes after the versioned
   labels of its family.
4. Label (case-insensitive, then exact), then `id`, as final tie-breaks.

Tier no longer takes part in the order.

Parsing the label:

- The version is the first run of digits and dots in the label, read as a
  dotted list of integers: `5.5` is `[5,5]`, `4.10` is `[4,10]`, `5` is `[5]`.
  Trailing zero parts are dropped, so `5.0` equals `5`.
- The family is the text before the version, lowercased, with `-`, `_` and
  runs of whitespace folded to one space and trimmed. A label with no
  version is its own family under the same folding, so `Opus` and `Opus 5.5`
  share the family `opus`.
- In an OpenCode label (`Provider · Model`), the version is read from the
  part after the last ` · `, and the provider stays part of the family. A
  digit in the provider name (`302.AI`) is not a version.

Examples:

| Input labels (same tier or not) | Output order |
| --- | --- |
| `Opus 4.6`, `Opus 5.5`, `Opus 5`, `Opus 4.8` | `Opus 5.5`, `Opus 5`, `Opus 4.8`, `Opus 4.6` |
| `Opus 4.9`, `Opus 4.10` | `Opus 4.10`, `Opus 4.9` |
| `Fable 5.1`, `Fable 5.2` | `Fable 5.2`, `Fable 5.1` |
| `Haiku 4.5` (Fast), `Opus 4.6` (Strong), `Haiku 4` (Fast) | `Opus 4.6`, `Haiku 4.5`, `Haiku 4`: each family contiguous |
| `Opus 5.5 Preview`, `Opus 5`, `Opus 4 (deprecated)` | `Opus 5`, `Opus 5.5 Preview`, `Opus 4 (deprecated)` |
| `GPT-6.1 Sol`, `GPT-5.3 Codex`, `GPT Sol` | `GPT-6.1 Sol`, `GPT-5.3 Codex`, `GPT Sol` |

Invariants:

- The same candidates in any input order give the same output.
- `default_for_tier` is computed exactly as before. Only the output order
  changes.
- Code that picks a model from the catalog picks the same one as before.
  Several callers read list position and relied on the old tier-first order:
  the preselected default in the Claude, Codex, OpenCode, Cursor and ACP
  descriptors ("Standard default, else the first default"), the connector
  run fallback (`models.first()`), and the direct-chat fallback (first
  available model). They now choose by tier explicitly
  (`model_catalog::preselected_default`, `model_catalog::cheapest`), so a
  newest-first list cannot make them land on a premium model.
- A last-known-good catalog read from the on-disk cache is put in the same
  order, so a cache written before this change does not show the old order.
- No protocol change: `ModelOption` is untouched, no generated artifact
  changes.
- The frontend keeps rendering `adapter.models` in the order received.

## Unit Tests

`src-tauri/bridge-core/src/model_catalog.rs`, `mod tests`:

- `sorts_versions_newest_first_within_a_family`: `Opus 4.6`, `Opus 5.5`,
  `Opus 5`, `Opus 4.8` give `Opus 5.5, Opus 5, Opus 4.8, Opus 4.6`.
- `compares_versions_numerically`: `Opus 4.9`, `Opus 4.10` give `4.10` first.
- `keeps_a_family_together_across_tiers`: one family in Fast and Strong tiers
  with another family between them by tier stays contiguous.
- `orders_preview_and_deprecated_after_stable`.
- `unknown_lifecycle_sorts_with_stable`: a Stable default and Unknown
  siblings of one family stay in version order.
- `unversioned_labels_follow_their_versioned_family`: `Opus`, `Opus 4.6`
  give `Opus 4.6, Opus`.
- `opencode_provider_names_do_not_read_as_versions`: `302.AI · Model 1`
  versus `Anthropic · Claude Opus 4.6`.
- `version_key` helper: `5.5`, `4.10`, `5`, `5.0`, `GPT-5.3 Codex`, `o3`,
  no digits.
- `normalization_is_deterministic_and_deduplicated`: updated for the new
  order; every permutation of the input gives the same output.
- `last_known_good_cache_is_reordered`: a cache file written in the old order
  comes back newest first.
- `preselected_default_prefers_standard_then_cheapest_tier`: Standard
  default wins wherever it sits; with no Standard default, the Fast default
  wins over a Strong one listed first.
- `cheapest_ignores_list_position`: a Fast model listed after Strong ones is
  chosen.
- Existing `promotion_requires_stable_available_compatible_models` and
  `newer_stable_discovery_can_become_the_standard` pass unchanged.

## Integration / Functional Tests

`src-tauri/bridge-core/src/adapters.rs` tests (the real Claude and Codex
discovery path: provider rows, `runtime_candidates_with_fallbacks`,
`model_catalog::resolve`):

- `claude_sdk_catalogue_lists_newest_first`: an SDK catalogue with Fable and
  Opus rows in SDK order ends up with Opus 5.5, 5, 4.8, 4.7, 4.6 and
  Fable 5.2, 5.1 newest first, and the tier defaults equal those before the
  change.
- `codex_catalogue_lists_newest_first`: Codex curated fallback and a
  discovered Codex catalogue both list newest first.
- Existing adapter, Cursor, Grok/ACP, Pi and OpenCode catalogue tests pass,
  with assertions on positional order updated only where they encoded the
  old tier-then-label order.

`src/components/ChatModelControl.test.tsx`:

- `renders a harness's models in catalog order`: rows inside a group follow
  `adapter.models` exactly, even when that order is not alphabetical or by
  tier. Guards against a frontend re-sort.

## Smoke Tests

- `cargo test -p bridge-core model_catalog` passes.
- `cargo test -p bridge-core` passes (full crate).
- `bun run build` passes.

## E2E Tests

N/A: no Playwright spec covers live model discovery, and the order is fixed
in the backend. The frontend test above covers the render path.

## Manual / cURL Tests

- Render the picker with a newest-first Claude catalogue in a jsdom or
  browser harness and confirm the rows read Opus 5.5, Opus 5, Opus 4.8,
  Opus 4.7, Opus 4.6, then Fable 5.2, Fable 5.1.
- Lint ratchets: `bun run lint` and `node scripts/clippy-ratchet.mjs` report
  no new violations.
