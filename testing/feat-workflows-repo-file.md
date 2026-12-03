# feat/workflows-repo-file — Test Contract

Locked before implementation. Issue: Workflows P2.3 (Phase 2b, export only): a
project workflow is exported as a TOML file in the repository's main checkout on
save. Two-way repo-to-Bridge sync moves to Phase 3.

## Format and round-trip

| ID | Expectation |
|----|-------------|
| R1 | A project workflow exports to `.bridge/workflows/<slug>.toml` in the project's main checkout (`projects.path`), never a run's worktree. The file carries `schema_version = 1` and every field of `WorkflowDefinition` except `project_id` (supplied by the repository on read). Parsing the rendered file with `project_id` yields a `WorkflowDefinition` equal to the original, with the identical canonical `digest`. |
| R2 | The parser uses `deny_unknown_fields` on every table and refuses unknown fields, an unsupported or missing `schema_version`, missing required fields, or invalid TOML without changing anything. `project_id` inside the file is refused as an unknown field. |
| R3 | Multi-step workflows preserve `steps[i].servers = None` vs `Some([])` vs `Some([...])`, `steps[i].files`, `steps[i].effort`, `always_allow`, all `WorkflowTrigger` variants (`manual`, `schedule`, `event` with optional `repo`/`channel`/`from`/`batch`), optional budget ceilings, `expected_result`, and `notify`. |

## Naming, moves and deletion

| ID | Expectation |
|----|-------------|
| R4 | Filenames use an ASCII-lowercase slug (`[a-z0-9-]`, max 64 chars, fallback `workflow`). Two workflows in the same project never overwrite each other: if `.bridge/workflows/<slug>.toml` is already owned by another workflow in the database or already exists on disk when assigning a new path, Bridge appends `-<short-id>` (and a numeric suffix if needed). Re-saving the same workflow in the same project keeps its assigned `repo_file_path` stable. |
| R5 | No-project workflows (`project_id = None`) write no file and keep `repo_file_path = None` and `repo_file_error = None`. |
| R6 | Moving a workflow from no-project to a project exports a new file. Moving from project A to project B removes the file in A (if present and safe) and exports in B. Moving from project A to no-project removes the file in A and clears `repo_file_path` and `repo_file_error`. Deleting a workflow in Bridge removes its exported file (if present and safe). Deleting the file manually on disk never deletes the workflow or its run history; the next save writes the file again. |
| R6b | A Bridge Cloud sync update detaches a workflow from its project and a sync tombstone deletes it; either removes the workflow's exported file (if present and safe) and clears `repo_file_path` and `repo_file_error`. |

## Main-checkout write safety

| ID | Expectation |
|----|-------------|
| R7 | Writes go through a sibling temporary file created with `create_new(true)` and atomically renamed over the target. When the existing file already matches the rendered bytes, Bridge skips rewriting. |
| R8 | Any symlink at `.bridge`, `.bridge/workflows`, or the target file — or any path outside `.bridge/workflows/<file>.toml` — is refused for both write and delete. |
| R9 | An export failure (missing project folder, symlink refusal, permission error) never rolls back or blocks saving the workflow revision (including `AlwaysAllow` saves). Instead `repo_file_error` records the reason on the workflow and clears once a later save exports cleanly. |

## Persistence and protocol

| ID | Expectation |
|----|-------------|
| R10 | Migration 121 adds `repo_file_path` and `repo_file_error` to `workflows` idempotently; existing rows survive with `NULL`. |
| R11 | `Workflow` and `WorkflowSummary` carry optional `repoFilePath` and `repoFileError` (`#[serde(default, skip_serializing_if = "Option::is_none")]`). Protocol 1.77 is additive: a 1.76 client pairs with a 1.77 daemon, and a 1.76 daemon refuses a 1.77 client. |

## UI

| ID | Expectation |
|----|-------------|
| R12 | `WorkflowDetail` shows a `Repo file` card with the monospace path when `repoFilePath` is set and an error note when `repoFileError` is set, and omits the card for no-project workflows. |
| R13 | `WorkflowsScreen` surfaces `repoFileError` on a workflow row when an export failed. |

## Tests

- `bridge-core`: `workflow_repo_file.rs` units + `proptest` round-trip/slug/parse tests covering R1–R9.
- `bridge-core`: `store.rs` migration 121 test (R10).
- `bridge-protocol`: round-trip and handshake 1.77 tests (R11).
- `bridged/tests/workflows.rs`: journey E10 proving save, edit, move, delete, and no-project export behavior through the daemon against a real temp project directory.
- Vitest: `WorkflowDetail` and `WorkflowsScreen` coverage for R12–R13.
- Mutation testing (`cargo mutants` on `workflow_repo_file` and changed code in `workflows.rs`) and property tests until non-equivalent mutants are killed.
- Gates: `cargo test --workspace`, `bun run build`, `bun run test`, clippy.
