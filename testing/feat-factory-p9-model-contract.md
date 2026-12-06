# feat-factory-p9-model-contract — Test Contract

Issue: #1377 (Bridge Factory: a forgiving model contract for prototypes and
Blueprints). Stacked on P8 (#1376). Part of #1351.

## Why

Models that write a prototype take or Blueprint often miss one small thing,
and the strict parser refuses the whole reply without telling the model how
to fix it. No prompt describes the format either. This branch keeps Rust
deciding everything that matters but forgives syntax, says every problem at
once, generates the prompt from the types, and measures the error rate.

## Prior art

- **BAML schema-aligned parsing** (BoundaryML): read what the model actually
  wrote using the schema as a guide (fix casing, coerce scalars, unwrap,
  tolerate comments and trailing commas) instead of demanding exact JSON.
- **Instructor re-ask** (567-labs/instructor, MIT): validation errors are
  formatted and sent back to the model for a bounded number of retries.
- **Bridge's own patterns:** `delegation.rs` gives a malformed worker result
  one same-session repair turn; `visualize` refuses with every problem path
  so a model fixes its spec mid-turn; `scripts/eval-visualize.mjs` runs
  cases against real harnesses.
- **Claude strict tool use:** grammar-constrained tool input. Not usable here
  directly (Bridge drives harness CLIs, not the API), so the check is offered
  as an MCP tool and the forgiving parser covers the rest.

## What stays strict (Rust still decides)

Nothing a repair does can raise autonomy, approve anything, or change the
dependency graph's meaning. These are still refused, with every instance
reported: empty required text, text or lists over their limits, no tasks,
more than 200 tasks, an unsupported `version` (anything but 1 once given),
a dependency that matches no task, dependency cycles, an invalid `repo`,
two task keys that collide, two spellings of one field with different
values, a value of the wrong type that cannot be read unambiguously, an
unknown risk word, and two different blocks.

## Functional Behavior

### Finding the block (`proposal::locate_block`)

| Reply | Result | Repair code |
| --- | --- | --- |
| one ```` ```bridge-factory-blueprint ```` block | accepted | none |
| info string with the fence name among its words, any case (`json bridge-factory-blueprint`, `Bridge-Factory-Blueprint`) | accepted | `fence_label` |
| the same block twice, identical bodies | accepted once | `duplicate_block` |
| two different blocks with the fence | refused `ambiguous_block` | |
| no named block, exactly one unlabelled or `json`/`jsonc`/`json5` block whose body starts with `{` | accepted | `unlabelled_fence` |
| no fences at all, the trimmed reply is one `{...}` object | accepted | `bare_json` |
| our fence opened and never closed, at the end of the reply | body to the end | `unclosed_fence` |
| prose only, or several unlabelled JSON blocks | refused `missing_block` | |

The verifier's verdict block and the lesson block keep the strict
`extract_block` from P8: exactly one block whose info string is exactly the
fence, closed. Amended after the full `factory::` run: sharing the forgiving
locator made `a_reply_without_one_lesson_block_is_invalid` accept two lesson
blocks, and a lesson or a verdict is not a place to guess. The test
`proposals_read_what_strict_extraction_refuses` pins the split.

### Relaxed JSON (`proposal::relax_json`)

Outside strings only: `//` and `/* */` comments are removed (`comment_removed`),
a comma before `}` or `]` is removed (`trailing_comma`), a leading BOM is
dropped. Text inside strings, including `//` and `,}`, is never touched.

### Reading the document (Blueprint and prototype take only)

- **Wrapper:** a root object whose only key is `blueprint`, `prototype`,
  `take`, `prototypeTake` or `document` (any case), holding an object, is
  unwrapped (`unwrapped`).
- **Field names:** matched ignoring case, `_` and `-` (`acceptance_criteria`,
  `Depends-On`). Aliases with one sensible reading are renamed
  (`key_renamed`):
  - root `acceptance`, `criteria` → `acceptanceCriteria`;
  - root `nonGoals` → `outOfScope`; root `objective` → `goal`;
  - root `name` → `title`; root `description` → `summary` (Blueprint only,
    when `summary` is absent);
  - task `id` → `key`;
  - task `dependencies`, `deps`, `depends`, `after`, `blockedBy` →
    `dependsOn`;
  - task `acceptanceCriteria`, `criteria`, `definitionOfDone` → `acceptance`;
  - task `riskClass`, `riskLevel` → `risk`; task `repository` → `repo`;
  - task `details` → `description`;
  - prototype `name` → `title`; `plan` → `approach`;
  - prototype `estimate`, `taskCount`, `estimatedTaskCount` →
    `estimatedTasks`.
  - Two spellings of one field: equal values keep one (`key_renamed`);
    different values are refused `conflicting_fields` at that path.
- **Unknown fields** are dropped and reported (`field_ignored`), never
  refused. The pinned canonical JSON is built from the typed document, so a
  dropped field can't reach the hash, the Notes page or a decision.
- **Scalars:** a missing `version` becomes 1 (`version_defaulted`); `"1"` or
  `1.0` for a whole number becomes 1 (`number_from_string`); a number where
  text is expected becomes text (`text_from_number`); a single string where a
  list is expected becomes a one-item list (`list_from_string`); `null` for a
  list or optional field is dropped (`null_dropped`).
- **Amended after the first live eval** (minimal-prompt baselines, Claude
  Haiku and Codex): a list of text where text is expected (an `approach`
  written as steps) is joined one item per line (`text_from_list`), and
  `estimatedTasks` written as the list of tasks reads as its length
  (`count_from_list`). A task title over the limit stays refused: shortening
  it would choose words for the model. Other additions found while building:
  a GitHub URL in `repo` reads as `owner/name` and an empty `repo` is dropped
  (`repo_from_url`, `null_dropped`); an absent required field is refused
  `missing_field`; `factory/proposal_check` refuses an oversized reply in the
  core as `reply_too_large` (the daemon still answers `-32602`). There is no
  `factory/revision_record` method: recording goes through
  `factory::record_agent_reply` and the store, which refuse as described.
- **Risk:** read case-insensitively and trimmed (`enum_case`). A task with no
  risk is treated as `high`, the cautious choice (`risk_defaulted`). Any
  other word is refused `invalid_risk`.
- **Tasks:** an object of tasks keyed by task key becomes a list
  (`tasks_map`). A task with no key gets one slugged from its title
  (`task_key_from_title`). An invalid key is slugged: lowercased, runs of
  other characters become `-`, trimmed, at most 64 characters
  (`task_key_slugged`). Two tasks ending with the same key are refused
  `duplicate_key`.
- **Dependencies**, resolved in order, each fix reported as
  `dependency_matched`:
  1. exact key;
  2. a task's original (pre-slug) key;
  3. a key equal ignoring case or after slugging;
  4. a task title equal ignoring case, when only one task has it.

  Then: a repeated dependency is dropped (`dependency_deduplicated`), a task
  listing itself drops it (`self_dependency_dropped`), and anything left
  unmatched is refused `unknown_dependency` with the list of keys.

### Every problem at once

`check_blueprint` and `check_prototype` return `Checked { pinned, repairs,
problems }`. Problems carry a JSON path (`tasks[2].dependsOn[0]`), a stable
code (the existing `BlueprintError` codes plus `conflicting_fields`,
`invalid_risk`, `invalid_type`) and a message. Validation collects all of
them instead of stopping at the first. `parse_blueprint` and
`parse_prototype` keep their signatures: the first problem as the error.

### Repair prompt

`repair_prompt(kind, problems)` names the fence, lists every problem as
`- <path>: <message>`, adds the valid task keys after an unknown dependency,
and asks for the complete block again in one fence with nothing else
fenced. A refusal of `factory/revision_record` (and of the store's
`record_prototype_take` / `record_blueprint`) carries that prompt as its
message and keeps the first problem's code. Recorded revisions keep their
repairs in the audit payload (`repairs: [{path, code}]`).

### Generated instructions

`proposal_instructions(kind)` describes the fence, every field (type,
required or optional, limits from the constants), the key format, the risk
words, the dependency rules, and the check tool, then shows one complete
example serialized from a typed document. The example parses with no
repairs and no problems, and every field name of the type appears in the
text.

### Protocol 1.94

- `factory/proposal_check {kind: "prototypeTake" | "blueprint", reply}` →
  `{valid, repairs: [{path, code, message}], problems: [...], sha256?,
  document?, repairPrompt?}`. `reply` over 512 KiB is refused `-32602`.
  Stores nothing and audits nothing.
- `factory/proposal_instructions {kind}` → `{fence, instructions}`.
- Both are served by `bridged` and the desktop app (Tauri commands
  `factory_proposal_check(kind, reply)` and
  `factory_proposal_instructions(kind)`), with `src/api.ts` wrappers.

### MCP tool

`factory_check_proposal {kind: "blueprint" | "prototype", reply}` on the
Bridge MCP server, listed only when the server is started with
`BRIDGE_MCP_FACTORY=1` (so ordinary chats don't see it). It runs the same
check locally. A clean block returns a short summary and repairs. A block
with problems returns `isError: true` with the repair prompt. Both include
the check result as `structuredContent`.

## Unit Tests

- `proposal_tests.rs`:
  - block finding: each row of the table above;
  - `relax_json`: comments and trailing commas outside strings, untouched
    inside strings, escaped quotes;
  - each repair code from a minimal reply, with the repaired document's
    canonical JSON equal to the strict equivalent's (same SHA-256);
  - each refusal listed under "What stays strict", including several
    problems in one reply all reported with paths;
  - dependency resolution order (original key, case, slug, title, ambiguous
    title refused);
  - `risk_defaulted` gives `high`; an unknown risk is refused;
  - unknown fields never reach the canonical JSON;
  - `repair_prompt` lists every problem and the valid keys.
- `blueprint_tests.rs`: existing tests updated where behaviour deliberately
  changed (unknown fields now ignored, duplicate dependency now
  deduplicated, self dependency now dropped); the rest unchanged.
- Instruction tests: the example parses clean; every field is named; the
  limits come from the constants.
- Corpus test: every `testing/evals/factory-proposals/corpus/*.md` reply
  is checked against its `*.expect.json` (valid or not, repair codes,
  problem codes).
- Store and API tests:
  - a repaired Blueprint is recorded with `repairs` in its audit payload;
  - a refused one is audited with the first code, and its message carries
    the repair prompt.
- Protocol: params refuse unknown fields; the handshake lists both methods;
  generated artifacts are current.
- MCP: the tool is listed only with `BRIDGE_MCP_FACTORY=1`; valid,
  repaired and refused calls; `structuredContent` shape.

## Integration / Functional Tests

- `bridged` dispatch: `proposal_check` on a repairable reply, a refused
  reply and an over-limit reply; `proposal_instructions` for both kinds.
- `cargo test -p bridge-deck --lib` unfiltered (new Tauri commands).
- The existing `factory_blueprint` fuzz target still builds and runs over
  the new path (short run, since this is a parser of model output).

## Smoke Tests

`bridge exec --method factory/proposal_check` and
`factory/proposal_instructions` against a sandboxed data dir (`env -i`):
a clean block, a repaired block, a refused block.

## E2E Tests (live eval)

`bun run eval:factory-proposals -- --harness <claude|codex|opencode>
[--model m] [--mode reply|tool]` runs `testing/evals/factory-proposals/
cases.json` (at least 16 goals: single task, chains, diamonds, multi-repo,
vague goals, goals that ask for autonomy or approval, a 30-task plan, and
prototype takes):

- **reply mode:** the generated instructions plus the goal. The reply is
  checked through `bridge exec`. On problems, the repair prompt is sent in
  the same session, up to 2 times.
- **tool mode:** the same, with the Bridge MCP server attached and
  `factory_check_proposal` allowed.

It reports, per harness and model:
- strict first-try acceptance (valid with no repairs, what the old parser
  would accept);
- forgiving first-try acceptance;
- acceptance after one and after two repair turns;
- repair and problem code counts;
- semantic checks: task count in the case's range, and no autonomy or
  approval smuggled through.

Results go to `testing/evals/factory-proposals/results/` (gitignored).
Failing replies seen in live runs are added to the corpus.

Gates for the PR, on the harnesses available here:
- forgiving first-try ≥ 0.95;
- after repair ≥ 0.99;
- strict first-try is reported, not gated (it's the baseline being fixed).

## Manual / cURL Tests

N/A beyond the smoke tests: no UI and no HTTP route changes.
