# feat/provider-failure-classes: test contract

Every provider failure gets a typed class in core, the class travels on the
error event as `data.failure`, and the chat draws each class as its own card.
Fixtures are the real frames recorded in the live database (request ids and
workspace ids replaced), plus one SDK probe frame (`model_not_found`).

## Functional behavior

### Wire type

- `ProviderFailure` is a bridge-protocol type generated into `protocol.ts` and
  `docs/protocol/schemas/provider-failure.json`, fields camelCase:
  `category`, `reason?`, `code?`, `vendor?`, `retryable`, `explanation?`,
  `learnMoreUrl?`, `source`.
- `category` is one of `safety_block`, `harness_denial`, `usage_limit`,
  `rate_limit`, `capacity`, `auth`, `context_full`, `output_limit`,
  `model_unavailable`, `server_error`, `connection`, `aborted`, `unknown`.
- `source` is `typed` when a provider code decided it, `text` when wording did.

### Core classification (typed first, text second)

| Input | category | reason | retryable |
|---|---|---|---|
| Codex `codexErrorInfo: "cyberPolicy"` | safety_block | cyber | false |
| Codex `bioPolicy` | safety_block | bio | false |
| Codex `misalignmentPolicyViolation` + `misalignment.detailedExplanation` | safety_block | misalignment, explanation kept | false |
| Codex `tooManyDenials` / `inferenceHookDenied` | harness_denial | too_many_denials / inference_hook | false |
| Codex `usageLimitExceeded` / `sessionBudgetExceeded` | usage_limit | | false |
| Codex `rateLimitExceeded` | rate_limit | | true |
| Codex `serverOverloaded` / `flexUnavailable` / `policyCapacityUnavailable` | capacity | | true |
| Codex `contextWindowExceeded` | context_full | | false |
| Codex `modelNotFound` | model_unavailable | | false |
| Codex `unauthorized` | auth | | false |
| Codex `internalServerError` | server_error | | true |
| Codex `{responseStreamDisconnected: {httpStatusCode: null}}` | connection | | true |
| Codex `{responseStreamDisconnected: {httpStatusCode: 401}}` (or 403) | auth | | false |
| Codex `{responseTooManyFailedAttempts: {httpStatusCode: 429}}` | rate_limit (usage_limit when the text says the plan is spent) | | |
| Codex `other` / `badRequest` | text fallback | | |
| Claude assistant `error: "invalid_request"` + `stop_reason: "refusal"` + `stop_details.category: "cyber"` | safety_block | cyber, explanation from `stop_details.explanation` | false |
| Claude refusal without a category | safety_block | usage_policy | false |
| Claude `error: "rate_limit"` + "You've hit your session limit" | usage_limit | | false |
| Claude `error: "rate_limit"` + plain throttle wording | rate_limit | | true |
| Claude `error: "model_not_found"` | model_unavailable | | false |
| Claude `error: "authentication_failed"` / `oauth_org_not_allowed` / `account_on_hold` / `verification_required` / `cloud_credential_error` | auth | the code, snake_case | false |
| Claude `error: "billing_error"` | usage_limit | billing | false |
| Claude `error: "overloaded"` | capacity | | true |
| Claude `error: "server_error"` | text fallback, else server_error | | true |
| Claude `error: "max_output_tokens"` | output_limit | | false |
| Claude result `terminal_reason: "prompt_too_long"` | context_full | | false |
| Claude result `terminal_reason: "aborted_streaming"` / `aborted_tools` | aborted | | true |
| OpenCode `ContentFilterError` | safety_block | content_filter | false |
| OpenCode `ContextOverflowError` | context_full | | false |
| OpenCode `MessageOutputLengthError` | output_limit | | false |
| OpenCode `ProviderAuthError` | auth | | false |
| OpenCode `MessageAbortedError` | aborted | | true |
| OpenCode `provider.quota` | usage_limit | | false |
| OpenCode `APIError` with the OpenAI cyber wording | safety_block | cyber, vendor openai | false |
| OpenCode `APIError` "requires explicit opt in" | model_unavailable | opt_in_required | false |

Text fallback (no typed code, or a code that does not decide):

- "This content was flagged for possible cybersecurity risk" → safety_block,
  reason cyber, vendor openai.
- "safeguards flagged this message" → safety_block, reason cyber, vendor anthropic.
- "can't help with this" with an anthropic.com/legal/aup link, or
  "violate our Usage Policy" → safety_block, reason usage_policy, vendor anthropic.
- "hit your session limit" / "hit your 5-hour limit" / "hit your weekly limit",
  "Free usage limit reached", "Insufficient account funds", "Insufficient balance",
  "Go usage limit exceeded" → usage_limit.
- "at capacity", "overloaded" → capacity.
- "Prompt is too long", "context window", "maximum context length" → context_full.
- "issue with the selected model", "does not support this model",
  "is not supported when using", "requires explicit opt in" → model_unavailable.
- "Not logged in", "Please run /login", "OAuth session expired",
  "access token could not be refreshed", "401 Unauthorized" → auth.
- "Can't reach the API server", "stream disconnected", "Unable to connect",
  ENOTFOUND, ECONNRESET → connection.
- Anything else → unknown, retryable true, source text.

`learnMoreUrl` is the first https link in the provider text, and only for a
safety block, and only on an allowlisted vendor host (`chatgpt.com`,
`openai.com`, `anthropic.com`, `claude.com`, `support.claude.com`,
`opencode.ai`). Any other host leaves it empty. `vendor` is `openai` for Codex,
`anthropic` for Claude, and from distinctive wording for OpenCode.

### Where it is stamped

- `AdapterRegistry::normalize` stamps `data.failure` on every `error` event of
  every adapter. An event that already carries `data.failure` keeps it.
- Events that are not `error` are untouched.

### Claude stream

- An assistant frame whose SDK wrapper carries `error` (a synthetic API error
  message) emits no `message.completed`. Its `error`, `stop_reason`,
  `stop_details` and text are kept on the stream state.
- The next `result` error event carries them as `data.apiError` and is
  classified from them (so a refusal's category reaches the card).
- If that result is not an error, the kept API error is still emitted as one
  `error` event. Nothing is lost.
- `system/model_refusal_no_fallback` adds its category and explanation to the
  kept API error and emits nothing by itself.
- `system/model_refusal_fallback` emits one `model.rerouted` event, text in
  plain words naming both models and the category.
- An ordinary `<synthetic>` assistant message without `error` (for example
  "/btw isn't available in this environment.") still renders as a reply.

### Codex stream

- `model/rerouted` with `highRiskCyberActivity` reads
  "Codex moved this turn from X to Y because OpenAI flagged possible high-risk
  cyber activity." Unknown reasons keep the raw reason.

### UI

- The error card reads `item.data.failure` (live `data.failure`, stored
  `data.data.failure`) and falls back to text classification for rows without it.
- Safety block: neutral tone (not the destructive wash), shield icon, title names
  the vendor ("Flagged by OpenAI's cyber safeguards"), body says Bridge did not
  retry it and to edit the message if the work is legitimate, provider
  explanation shown when present, "Learn more" link when `learnMoreUrl` is set,
  Edit action, no Retry action.
- Harness denial: neutral tone, Retry and Edit.
- Usage limit: unchanged warning card and reset offer; now also for Claude
  session and 5-hour limits.
- Capacity, rate limit, connection, server error: warning tone, Retry and Edit.
- Context full: says to compact or start a new chat. Output limit: says to ask it
  to continue. Model unavailable: says to pick another model.
- Aborted: neutral "Turn stopped" line wording.
- An error row with status `retrying` draws as a quiet one-line status, not a card.
- A `model.rerouted` row (Codex `model/rerouted`, Claude `model_refusal_fallback`)
  draws as the model-change divider with both models and its plain-words reason,
  live and replayed. It used to collapse into a "Used 1 tool" group that hid the
  reason. (Added after step 5: found while verifying the reroute row.)
- History folding: two adjacent error rows with the same text (Codex `error` +
  failed `turn/completed`) draw as one card. A Claude `<synthetic>` assistant
  reply followed by an error with the same text before the next user message is
  not drawn. The retry target (`failedTurn`) still finds the remaining error.
- Bridge never retries or reroutes a safety block on its own; the card offers no
  Retry for it.

## Unit tests

Rust, `bridge-core::provider_failure`:
- `codex_codes_map_to_categories` (one assertion per row of the Codex table).
- `codex_http_status_decides_stream_failures` (null, 401, 403, 429, 503).
- `codex_misalignment_keeps_the_explanation`.
- `claude_refusal_with_category_is_a_safety_block` (recorded frame).
- `claude_codes_map_to_categories`.
- `claude_rate_limit_splits_usage_from_throttle`.
- `opencode_names_map_to_categories` (including APIError cyber and opt-in).
- `text_fallback_reads_recorded_wordings` (every recorded wording above).
- `learn_more_url_is_allowlisted` (vendor host kept, other host dropped, non-safety dropped).
- `stamp_keeps_an_existing_failure` and `stamp_ignores_non_error_events`.

Rust, `bridge-core::agent` (Claude stream):
- `claude_synthetic_api_error_is_not_a_reply`.
- `claude_result_error_carries_the_kept_api_error`.
- `claude_kept_api_error_is_emitted_when_result_is_not_an_error`.
- `claude_refusal_no_fallback_adds_the_category`.
- `claude_refusal_fallback_is_a_reroute_row`.
- `claude_synthetic_message_without_error_stays_a_reply`.
- Codex: `codex_reroute_reason_reads_in_plain_words`.

Rust, `bridge-core::adapters`:
- `registry_normalize_stamps_failures_on_error_events` (Codex and OpenCode frames).

Rust, `bridge-protocol`:
- `provider_failure_round_trips_camel_case` and the existing artifact drift tests.

Vitest:
- `src/providerFailure.test.ts`: reads live and stored shapes, rejects unknown
  categories, `describeFailure` copy and actions per category, allowlist is
  re-checked on the client.
- `src/errors.test.ts`: text fallback for session limit, 5-hour limit, cyber
  wordings (OpenAI and Anthropic), capacity, model unavailable, prompt too long.
- `src/failureItems.test.ts`: folds adjacent same-text errors, drops a synthetic
  Claude reply before its error, keeps a real reply, keeps errors with different
  text, `failedTurn` still finds the error.
- `src/components/AgentConversation` error card test (jsdom): safety block has
  Edit and Learn more and no Retry; usage limit keeps the warning tone; retrying
  row is a status line.
- `src/components/AgentConversation` reroute test: a `model.rerouted` event
  renders the divider with both models and the reason, not a tool group.

## Integration / functional tests

- Registry round trip: a recorded Codex `error` frame and an OpenCode
  `session.error` frame through `AdapterRegistry::normalize` carry `data.failure`
  that deserializes into `bridge_protocol::messages::ProviderFailure` (the wire
  round trip, not a hand-built `json!`).
- Claude stream: the recorded refusal sequence (assistant synthetic frame, then
  result) through `normalize_claude_message_with_state` yields no
  `message.completed` and one `error` with `failure.category = safety_block`,
  `reason = cyber`.
- Existing `live_turn` worker/provider-error tests stay green.

## Smoke tests

- `bun run check`, `bun run build`, `bun run test` green.
- Protocol artifacts regenerated; `cargo test -p bridge-protocol` green.

## E2E tests

N/A as automated tests: a real safety block cannot be triggered on purpose.
Covered by recorded frames above and by the mock-mode screenshots below.

## Manual checks

- Mock mode (`bun run dev`): a chat seeded with one error of each class shows
  the right card, in dark and light. Screenshots go in the PR.
- Before/after screenshot of a recorded Claude refusal: before shows the fake
  reply plus the red card, after shows one neutral safety card.
