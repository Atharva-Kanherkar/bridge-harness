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
| protocol | 1.82, additive: a 1.81 client still pairs and never calls it; a 1.81 daemon refuses a 1.82 client. |
| client | `bridgeApi.draftWorkflowFromImport(content, projectId)`, with a mock-mode answer outside the desktop app. |

## Reading the file

| ID | Expectation |
|----|-------------|
| I1 | Content over 2 MiB is refused before parsing ("larger than 2 MiB"). The client checks the same size before sending. |
| I2 | The file is parsed only to `serde_json::Value` and walked by hand; no typed serde touches the export. Invalid JSON is refused with its line and column only, never with a quoted value. |
| I3 | n8n: an object with `nodes[]` and `connections`, whose nodes carry types beginning `n8n-nodes-base.` or `@n8n/`; also a top-level array of such workflows (`n8n export:workflow --all`). Zapier: an object with `zaps[]` whose nodes (a map or an array) carry `selected_api`. Anything else is refused: "This isn't an n8n or Zapier export". |
| I4 | Refusals, each with a specific reason: invalid JSON, too large, not an export, a workflow with zero nodes, a connection cycle, more than 50 workflows in one file, a node or connection that refers to a node that does not exist. The reason names the workflow and node only after the secret scrubber (I14) ran over them. |
| I5 | One draft per workflow in the file, in file order, each named after its source. |

## Translation

| ID | Expectation |
|----|-------------|
| I6 | Each parser is a pure function from the parsed value to plans: one trigger, then the actions reached from it in order (n8n `connections`, Zapier `parent_id`). A node reached twice appears once. |
| I7 | Triggers map only to exact equivalents. n8n Schedule/Cron and Zapier Schedule become `schedule { cron, timezone }`, checked with `Schedule::parse`; the timezone is n8n `settings.timezone`, else the person's. Slack mention, GitHub pull request opened / issue opened / review requested, Gmail new mail and Notion page added become the matching `event`, with `repo`, `channel` and `from` filled when the source says. A required field the source does not give (the GitHub repository, the Notion database) becomes a "fill this in" note. Manual becomes Run now. A webhook, a Linear trigger and everything else become Run now with a note naming the trigger (webhooks arrive in Phase 4). A schedule that does not parse becomes Run now with the reason. |
| I8 | A file with no trigger node at all runs on Run now, with a note saying so. A workflow with several triggers keeps the first that maps exactly (else the first) and names each other trigger in a note. |
| I9 | Apps map through one catalog (`workflow_import/catalog.rs`) to a connector family: Slack, GitHub, Gmail, Linear, Notion, Google Calendar, Google Drive, Google Sheets, Jira. An app becomes a grant only when `resolve_server` finds a configured server for it; a missing or `connected: false` server becomes "Connect X in Claude first". |
| I10 | A grant reads only when the source used a read operation on that app, and asks before writing only when the source used a write operation (catalog verb, Zapier `type_of: "write"`, or `asks_to_write` on the operation verb). An operation Bridge cannot classify asks before writing, with a note. A grant with neither is dropped. The trigger's own app is not granted: Bridge watches events itself. |
| I11 | Each mapped action is a step whose `servers` are exactly its grants (a single step leaves `servers` unset). More than `MAX_STEPS` actions are packed in order into at most `MAX_STEPS` steps, with a note. Every grant is used by a step. The agent and model are the draft context's (Claude). |
| I12 | Branches: an n8n IF or Switch, and a Zapier Filter or Paths, turn the actions under them into "Only if …" instructions when the condition is readable from allowlisted fields (a field, an operator, a short value); otherwise "Only when the condition of X holds" and a note naming the branch node. |
| I13 | Every node that is not translated is named in a note: unknown apps, Code/Function, HTTP Request, Set, Merge, Delay/Wait, Formatter, Webhook replies, disabled nodes, nodes not connected to the trigger. Sticky notes are counted in one note. None is dropped silently. |

## Secrets

| ID | Expectation |
|----|-------------|
| I14 | Never read: n8n `credentials`, `pinData`, `staticData`, Zapier `authentication_id`, HTTP headers, bodies and query strings, and every parameter not on the allowlist (Slack channel, GitHub owner/repository, Notion database name, Gmail sender filter, schedule fields, `resource`/`operation`, branch conditions). Every string that reaches the draft or a refusal passes a scrubber (`xox[abpr]-`, `xapp-`, `ghp_`/`gho_`/`ghs_`/`ghu_`, `github_pat_`, `sk-`, `AKIA`, `Bearer …`, JWTs, long high-entropy tokens) and a hidden value is noted. Names and notes are length-capped. Nothing in the import path logs content. |
| I15 | Nothing is saved: the import takes no database handle, writes no row, and the editor saves only when the person presses Save. |

## UI

| ID | Expectation |
|----|-------------|
| U1 | The Workflows page has an "Import" button beside "Draft it" that opens a file picker for `.json`. A file over 2 MiB is refused in the page. One draft opens the editor prefilled with its notes. Several drafts list by name; each row opens its draft. A refusal shows its reason. Nothing is saved until Save. |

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
| `malformed/*.json` | Invalid JSON, not an export, zero nodes, cycle, unknown parent, 51 workflows. |

`cases.json` lists, per fixture, the expected format, draft count, trigger,
grants and note substrings, plus the fills the notes ask for.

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
- `bridge-core` fuzz target `workflow_import`: arbitrary bytes and structure-aware JSON; no panic, deterministic, no over-grant, no canary emitted.
- `bridge-protocol`: method registry, round trip, handshake 1.82.
- Vitest: `WorkflowsScreen.test.tsx` — import one, import many, refusal, nothing saved until Save (U1).
- Mutation testing (`cargo mutants` on `workflow_import*`) until non-equivalent mutants are killed.
- Gates: `bun run build`, `bun run lint`, `bun run check`, clippy ratchet, `cargo test -p bridge-core workflow_import`, `-p bridge-protocol`, `-p bridged`.
