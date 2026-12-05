# feat/workflows-import — Test Contract

Locked before implementation. Issue: Workflows P3.2 (Phase 3): import an n8n or
Zapier export as a draft. The import prefills the editor, says plainly what it
could not translate, and saves nothing. No model call: like
`draft_from_session`, the translation is deterministic Rust.

## Wire

| Name | Shape |
|------|-------|
| method | `workflows/draft_workflow_from_import` |
| params | `DraftWorkflowFromImportParams { content: String, projectId?: string \| null }` (`deny_unknown_fields`, camelCase) |
| result | `WorkflowImportResult { format: "n8n" \| "zapier", drafts: ImportedWorkflowDraft[] }` |
| draft | `ImportedWorkflowDraft { sourceName: String, draft: WorkflowDraft }` |
| protocol | 1.84 is additive. A 1.83 client still pairs and never calls it. A 1.83 daemon refuses a 1.84 client. |
| client | `bridgeApi.draftWorkflowFromImport(content, projectId)`, with a mock-mode answer outside the desktop app. |

## Reading the file

| ID | Expectation |
|----|-------------|
| I1 | Content over 900 KiB is refused before parsing ("larger than 900 KiB"). The client checks the same size before sending. |
| I2 | The file is parsed only to `serde_json::Value` and walked by hand; no typed serde touches the export. Invalid JSON is refused with its line and column only, never with a quoted value. |
| I3 | n8n: an object with `nodes[]` and `connections`, whose nodes carry types beginning `n8n-nodes-base.` or `@n8n/`; also a top-level array of such workflows (`n8n export:workflow --all`). Zapier: an object with `zaps[]` whose nodes (a map or an array) carry `selected_api`. Anything else is refused: "This isn't an n8n or Zapier export". |
| I4 | Refusals, each with a specific reason: invalid JSON, too large, not an export, a workflow with zero nodes, a connection cycle, more than 50 workflows in one file, a connection from or to a node that does not exist, a connection whose `node` is not a string (never dropped silently), a Zapier step whose `parent_id` is not a step id or names a missing step, duplicate Zapier step ids. A refusal never quotes the export, not even a workflow or node name: it says "Workflow 2 in this n8n file" or "Zap 1 in this file", and "node 3", 1-based. |
| I5 | One draft per workflow in the file, in file order, each named after its source. |

## Translation

| ID | Expectation |
|----|-------------|
| I6 | Each parser is a pure function from the parsed value to plans: one trigger, then the actions reached from it in depth-first order by port (n8n `connections`, Zapier `parent_id`). A node reached by several paths appears once, under every path's condition joined by "or"; when any path reaches it unconditionally it has no condition. A condition longer than 400 characters (a lattice of branches, a huge IF) becomes a placeholder naming the node, with a note. |
| I7 | Triggers map only to exact equivalents. n8n Schedule/Cron and Zapier Schedule become `schedule { cron, timezone }`, checked with `Schedule::parse`; the timezone is n8n `settings.timezone`, else the person's. Slack mention and direct message, GitHub pull request opened / issue opened / review requested, Gmail new mail and Notion page added become the matching `event`, with `repo`, `channel` and `from` filled when the source says (Zapier Slack `params.channel`, GitHub `repo`, Gmail `from`, Notion `database_name`; n8n Slack `channelId`, GitHub owner/repository, Gmail `filters.sender`, Notion `databaseId`). Any other trigger filter, or one Bridge can't read (a Slack channel id, an expression, Gmail labels or a search, Slack `options.userIds`, any other Zapier trigger setting that isn't a credential), gets a note that the draft's trigger is wider. A required field the source does not give (the GitHub repository, the Notion database) becomes a "fill this in" note instead. Manual becomes Run now. A webhook, a Linear trigger and everything else become Run now with a note naming the trigger (webhooks arrive in Phase 4). A schedule that does not parse becomes Run now with the reason. |
| I8 | A file with no trigger node at all runs on Run now from every unlinked node, with a note saying so. A workflow with several triggers keeps the first in the file's node order that maps exactly (else the first) and names each other trigger in a note. The walk starts at the kept trigger alone: a step reached only from another trigger is left out of the instructions and the grants and named ("… starts from another trigger, so it was left out"). In a Zap, a root step that isn't a trigger is "not connected to the trigger" once a trigger exists. |
| I9 | Apps map through one catalog (`workflow_import/catalog.rs`) to a connector family: Slack, GitHub, Gmail, Linear, Notion, Google Calendar, Google Drive, Google Sheets, Jira. An app becomes a grant only when `resolve_server` finds a configured server for it; a missing or `connected: false` server becomes "Connect X in Claude first". |
| I10 | A grant reads only when the source used a read operation on that app, and asks before writing only when the source used a write operation (catalog verb, Zapier `type_of: "write"`, or `asks_to_write` on the operation verb). An operation Bridge cannot classify is read on, writes off, with a note. A grant with neither is dropped. The trigger's own app is not granted: Bridge watches events itself. An n8n node that leaves out its operation takes the default resource's default operation only where the catalog is certain of it for that node's `typeVersion` (Slack 1–2.7 post, GitHub 1–1.1 create, Gmail 2–2.2 send, Linear 1–1.1 create, Google Calendar 1–1.4 create, Google Sheets 3–4.7 read, Jira 1 create); anywhere else (Notion, Google Drive, other versions, another resource) it is unknown. A default never becomes a write by guesswork. |
| I11 | Each mapped action is a step whose `servers` are exactly its grants (a single step leaves `servers` unset). More than `MAX_STEPS` actions are packed in order into at most `MAX_STEPS` steps, with a note. Every grant is used by a step. The agent and model are the draft context's (Claude). Every draft fits what `workflows::validate` lets a workflow save (`within_save_limits`): a name of at most 80 characters, one to five steps of non-empty instructions of at most 20,000 characters, an expected result of at most 2,000, event filters of at most 200 and a valid repository. A step that would be longer first has its conditions shortened to 60 characters each, then is cut, with a note either way. |
| I12 | Branches: an n8n IF, Filter or Switch, and a Zapier Filter or Paths, turn the actions under them into "Only if …" instructions when the condition is readable from allowlisted fields (a field, an operator, a short value); otherwise "Only if the \"X\" condition holds" and a note naming the branch node. A comparison whose data operand (the left side, or an expression on the right; a Zapier key or `{{..}}` value) names a header, cookie, query, auth, authorization, token, password, secret, key, signature or credential (any case, any part of a word) is never written: the whole branch becomes the placeholder, with a note naming the node ("checks a header, cookie, query string or credential"). An "or" inside an "and" is parenthesised. |
| I13 | Every node that is not translated is named in a note: unknown apps, Code/Function, HTTP Request, Set, Merge, Delay/Wait, Formatter, Webhook replies, disabled nodes, nodes not connected to the trigger. Sticky notes are counted in one note. None is dropped silently. |

## Secrets

| ID | Expectation |
|----|-------------|
| I14 | Never read: n8n `credentials`, `pinData`, `staticData`, Zapier `authentication_id`, HTTP headers, bodies and query strings, and every parameter not on the allowlist (Slack channel, GitHub owner/repository, Notion database name, Gmail sender filter, schedule fields, `resource`/`operation`, branch conditions). Every string that reaches the draft or a refusal passes a scrubber (`xox[abpr]-`, `xapp-`, `ghp_`/`gho_`/`ghs_`/`ghu_`, `github_pat_`, `sk-`, `AKIA`, JWTs, long high-entropy tokens, and whatever follows `Bearer` or `Basic` up to the next space or quote, whatever its length) and a hidden value is noted. Every string is scrubbed whole before it is cut: names, labels, notes, instructions, source names, node types and Zapier app and action names; a cut never leaves a token fragment. A trigger repository that held a secret is dropped and asked for. Names and notes are length-capped. Nothing in the import path logs content. |
| I15 | Nothing is saved: the import takes no database handle, writes no row, and the editor saves only when the person presses Save. |

## UI

| ID | Expectation |
|----|-------------|
| U1 | The Workflows page has an "Import" button beside "Draft it" that opens a file picker for `.json`. A file over 900 KiB is refused in the page. One draft opens the editor prefilled with its notes. Several drafts list by name; each row opens its draft. A refusal shows its reason. Nothing is saved until Save. |
| U2 | An import that answers after the person opened an editor (New workflow, another draft, Edit), chose a workflow or tab, or started another import is dropped: it neither replaces the open editor nor lists drafts nor shows an error. |

## Fixtures

`testing/fixtures/workflow-import/` (the Zapier files are synthetic, built from
Zapier's documented export shape; no real Zapier export was available, and the
fixtures' README says so):

| File | Covers |
|------|--------|
| `n8n-standup.json` | Recorded-shape n8n 1.x export (`name`, `nodes[{id,name,type,typeVersion,position,parameters,credentials}]`, `connections`, `settings`, `pinData`, `meta`): weekday schedule, GitHub read, Slack post, a Code node. |
| `zapier-mentions.json` | Synthetic Zapier export: Slack mention trigger, Notion create, Slack reply. |
| `n8n-branching.json` | IF with a readable condition, Switch with an unreadable one. |
| `n8n-many-actions.json` | Seven actions packed into five steps. |
| `n8n-webhook.json` | Webhook trigger, HTTP Request, Respond to Webhook. |
| `n8n-unknown-nodes.json` | Unknown app, Set, Merge, Wait, disabled node, orphan, sticky note. |
| `n8n-multi.json` | Top-level array of three workflows (`export:workflow --all`). |
| `zapier-paths.json` | Synthetic Zapier Paths and Filter, Zapier schedule. |
| `n8n-github-trigger.json` | GitHub pull-request trigger without a repository (fill-in note). |
| `n8n-header-condition.json` | IF on `headers.authorization` against `Bearer demo`, and a Filter on `query.api_key`: both left out and named. |
| `n8n-two-triggers.json` | A schedule and a webhook: only the schedule's steps and grants, the webhook's named as starting from another trigger. |
| `n8n-shared-action.json` | One Slack step reached by two branch paths, and a step after a join: conditions joined by "or". |
| `malformed/*.json` | Invalid JSON, not an export, zero nodes, cycle, a connection to a missing node, a connection without a node name, unknown parent, a non-id parent, Zapier cycle, 51 workflows. |

`cases.json` lists, per fixture, the expected format, draft count, trigger,
grants, note and instruction substrings, text that must be absent, plus the
fills the notes ask for.

## Bars

- **Acceptance:** after applying the scripted fills each recorded fixture asks
  for, every draft passes `workflows::validate`.
- **Over-grant gate (like C14):** across all fixtures, zero grants for a server
  the source did not use, and zero `Ask` writes unless some source step on that server is classified as a write.
  An operation Bridge cannot classify gets read on, write `never` and a note
  ("couldn't tell whether ... changes anything, so writes are off for it"); only
  a recognised write verb yields `Ask`.
- **Secret canary:** canaries planted in every credentials, parameter, header,
  `pinData` and `staticData` field never appear in a serialized result, a
  refusal reason, or the import module's own output (it has no logging).

## Tests

- `bridge-core`: `workflow_import/tests.rs` — fixture-driven cases (I3–I13), acceptance, over-grant gate, secret canary (I14), malformed refusals (I1, I2, I4), no-database (I15), scrubber units, catalog units.
- `bridge-core` fuzz target `workflow_import`: arbitrary bytes and structure-aware JSON (including IFs of up to 1,020 comparisons, some on headers); no panic, deterministic, no over-grant, no canary emitted, every draft within the save limits.
- `bridge-protocol`: method registry, round trip, handshake 1.84.
- Daemon journeys E13 and E14 verify draft import and a workflow-specific refusal of a 1.5 MiB export on a connection that stays usable.
- Vitest: `WorkflowsScreen.test.tsx` — import one, import many, refusal, nothing saved until Save (U1); a late import dropped after New workflow, a late list dropped, a newer import winning over an older one (U2).
- Mutation testing (`cargo mutants` on `workflow_import*`) until non-equivalent mutants are killed.
- Gates: `bun run build`, `bun run lint`, `bun run check`, clippy ratchet, `cargo test -p bridge-core workflow_import`, `-p bridge-protocol`, `-p bridged`.
