# fix/antigravity-usage-analytics: Test Contract

The Usage screen shows no Antigravity activity even though Bridge has run
Antigravity chats. Bridge records 800+ `usage_ledger` rows for
`antigravity-acp`, but every one is an ACP `usage_update` context gauge with
no token counts, so the summary skips all of them. Antigravity does report
exact token counts in two places Bridge never reads:

1. The `session/prompt` response carries `usage` (ACP's unstable
   `unstable_end_turn_token_usage`): per turn, `inputTokens` net of cache,
   `outputTokens` including `thoughtTokens`, `totalTokens = input + cachedRead
   + cachedWrite + output`. Confirmed in agy's own ACP server source and by a
   live three-turn probe (13,034 + 29 = 13,063; 2,170 + 10,977 + 29 = 13,176).
2. agy keeps one SQLite file per conversation under
   `~/.gemini/{antigravity-acp,antigravity-cli,antigravity}/conversations/`.
   Each `gen_metadata` row is a `CortexStepGeneratorMetadata` protobuf with one
   model call's `ModelUsageStats` (field numbers taken from the descriptor
   embedded in the agy binary).

## Functional Behavior

- After a history scan, the Usage screen lists Antigravity as a harness with
  its tokens, requests and cost, merged into one strip with live Antigravity
  chats (harness id `antigravity-acp`).
- Imported totals equal the provider's numbers exactly: per model call,
  uncached input = `input_tokens`, cache read = `cache_read_tokens`, cache
  write = `cache_write_tokens`, output = `output_tokens` (thinking included),
  reasoning = `thinking_output_tokens` (a breakdown of output, never added).
- A Bridge chat whose provider session matches an imported conversation is
  counted once (the transcript wins), never twice.
- A new Antigravity turn in Bridge writes one ledger row with real token
  counts from the prompt response, so it shows before any history scan.
- Gemini 4 Neon, Carbon and Hydrogen are priced at the published API rates;
  agy's serving ids (`-control`, `-tiered`, `-tiered-high`, thinking levels)
  price as their base model. A model with no published rate stays unpriced,
  never zero.
- Reading agy's databases never writes to them and never reads prompt or
  completion text into Bridge.

## Unit Tests

- Protobuf reader: varints, length-delimited fields, fixed32/64 skipping,
  packed and unpacked repeated `step_indices`; truncated or malformed input
  returns `None` and never panics.
- `parse_generation`: the probe's three rows (with and without cache) map to
  the exact buckets; output includes thinking; a row without usage, or with
  all-zero usage, is skipped; model comes from `response_model`, then
  `response_model_full`.
- Timestamp: `chat_start_metadata.created_at` wins; when absent, the earliest
  `created_at` of the row's steps is used; with neither, the row is skipped
  and counted as skipped.
- `canonical_model`: strips `-control`, `-tiered`, `-tiered-<level>` and a
  trailing thinking level; leaves unknown ids alone.
- ACP turn usage normalizer: agy's shape is exclusive input with thoughts in
  output; `totalTokens` decides between the four readings (input inclusive or
  exclusive of cache, thoughts inside or outside output); an inconsistent
  total falls back to the spec reading; missing optional fields stay unknown.
- Registry ACP agents (`provider.antigravity-acp`) route gauge and turn usage
  through the ACP normalizer, not the generic alias search.

## Integration / Functional Tests

- Importer end to end on temp conversation databases in all three roots:
  discovery, first scan imports every row, a second scan with no changes
  imports nothing, an appended row in one file reimports only that file, an
  edited row replaces (not duplicates) its observation, `max_records` yields
  `partial` then `complete`, a database without `gen_metadata` is skipped.
- A WAL-mode conversation database without `-shm` still opens read-only.
- `usage_summary::summarize` over a live Antigravity ledger row and an
  imported observation for the same provider session counts the session once.
- `acp_session`: a prompt response with `usage` emits one `usage.updated`
  event before `turn.completed`; one without `usage` emits none.
- `record_provider_usage` with that event writes a ledger row with the exact
  buckets, harness `antigravity-acp`, and a model-priced cost.
- Pricing: the bundled snapshot prices `gemini-4-neon` at input 3.00, cache
  read 0.15, output 15.00 USD per million.
- Real-data check: importing this Mac's `~/.gemini` into a scratch database
  reproduces the totals an independent Python decoder computes.

## Pre-PR

- `bun run build`, `bun run lint`, `bun run test` green. Mutation testing and
  fuzzing were skipped for this change at the user's request.
