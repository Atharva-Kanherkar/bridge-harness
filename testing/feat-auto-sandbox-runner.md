# feat/auto-sandbox-runner: Test Contract

## Functional Behavior

End-to-end execution of approved Auto mode goals inside an isolated sandbox with autonomous toolchain installation, agent-provided typed evidence, and host-side collection without Bridge-side verification or gating.

**Core rule:** Bridge collects, hashes, scrubs, and presents evidence; it never verifies, parses content to decide pass/fail, or gates run completion on evidence content.

### 1. Plan contract (wire and storage)
- `bridge-protocol/src/messages/auto.rs` defines `AutoGoalSpec`, `AutoGoalKind` (`code_change | new_project | ml_model | research_document | data_analysis | other`), `AutoDeliverable`, `DeliverableKind` (`branch | file | directory | model_weights | dataset | document | report`), `AutoEvidenceRequest`, `EvidenceKind` (`command_log | test_report | metrics | plot | screenshot | video | document | notebook | model_card | reproduce_script | citation_report | toolchain_ledger | other`), `AutoResourceRequest`, `GpuRequest`, `GpuKind`, and `SandboxCapabilities`.
- `AutoPlanProposal` replaces `verification_checklist: Vec<String>` with `goal_spec: AutoGoalSpec`.
- `ReviseAutoPlanParams` accepts optional `goal_spec: Option<AutoGoalSpec>` so a human can edit evidence requests, deliverables, or resource limits before approval.
- Protocol minor version bumps from `1.88` to `1.89`; `docs/protocol/schemas/` and `src/protocol/generated/protocol.ts` are regenerated cleanly with zero drift.
- Planner proposes default `AutoEvidenceRequest` items and `AutoDeliverable` items per `AutoGoalKind`.
- Legacy SQLite `auto_plan_proposals` rows (with only `verification_checklist_json`) decode cleanly into a fallback `AutoGoalSpec`; new rows persist `goal_spec_json`.
- Frontend `AutoPlanCard` renders typed evidence criteria, kind badges, optional hints, and resource summary while reading legacy `verificationChecklist` entries without error. Never branches on harness identity.

### 2. Resources, capabilities, and provider choice
- `PreflightReport` carries `capabilities: SandboxCapabilities { max_cpus, max_memory_mib, max_disk_gib, gpu }`.
- `TaskSpec` carries `resources: Option<AutoResourceRequest>`. `MicrosandboxProvider::prepare` applies requested `cpus`, `memory_mib`, and `max_wall_clock_secs` when supplied.
- Local providers (`microsandbox` on Apple Silicon/CPU Linux, `container`, `e2b`, `localWorktree`) report `gpu: None`.
- `SandboxService::select_for_auto_with_resources` filters providers by capability before applying `AUTO_PROVIDER_PRIORITY` and admission rules.
- Requesting a GPU when no available admitted provider offers one fails preflight with error code `sandbox.gpu_unavailable` and a clear message naming what is missing, before any VM starts.
- Requesting CPU, memory, or disk above all available admitted providers fails preflight with error code `sandbox.resources_unavailable` before any VM starts.
- `max_wall_clock_secs` is the only hard runtime stop. No USD budget gate.

### 3. Autonomous toolchain and harness recipes
- Sandboxes prepare with `EgressPolicy::guardrail()` (public internet open; private, loopback, link-local, metadata, and reserved ranges refused).
- Tool and harness secrets pass only through `ScopedSecretGrant.injected` placeholders; raw host secret values never enter VM env or files.
- Harness launch recipes ported for Claude Code (`IS_SANDBOX=1`, `--dangerously-skip-permissions`), Codex (`codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox`), and OpenCode (`opencode run`, `OPENCODE_PERMISSION` allow-all).
- Default base `SnapshotRecipe` uses a broad image (`node:22-bookworm` + python3, uv, build-essential, git).
- At start and end of a run, Bridge runs a host-supplied inventory script via `exec` covering `dpkg`, `apk`, `pip`/`uv`, `npm -g`, `cargo install`, `conda`, and executables on `PATH`.
- `diff_inventories` outputs `ToolchainLedger { entries: [{ manager, name, version, source, sha256, flags }], digest }` added to the evidence bundle as `EvidenceKind::ToolchainLedger`.
- Informational-only flags (never block or fail a run):
  - `recently_published`: first published fewer than 14 days before run timestamp.
  - `registry_unknown`: registry returned 404 for the package name.
  - `raw_url_install`: installed from a raw URL (release URL, `curl`, `wget`, direct URL to pip/npm).
  - `piped_shell_install`: installed via piped shell script (`curl ... | sh`, `wget ... | bash`).
- After a finished run, snapshot cache key is computed as `sha256(canonical_json({ recipeDigest, ledgerDigest }))` and `snapshot_build` is attempted on a best-effort basis (`Unsupported` is ignored).

### 4. Streaming file export and evidence collection
- `SandboxProvider::export_file(handle, path, dest, max_bytes)` validates `is_contained_path(path)`, refuses symlinks and workspace escapes, enforces `max_bytes`, streams files (including >50 MiB) to `dest` on the host, scrubs secrets with `Redactor`, and returns host-computed SHA-256 and byte count.
- Agent writes `.bridge/evidence/manifest.json` with `items: [{ request_id, kind, paths, summary, status, command }]` (`status`: `passed | failed | not_run`) and optional `notes`.
- Host stores bundle under `<data_dir>/auto-artifacts/<run_id>/` with canonical `evidence-manifest.json` containing `{ run_id, base, head, sandbox_digest, ledger_digest, reported_by: "agent", items, deliverables, notes }`.
- Files up to `MAX_ARTIFACT_FILE_BYTES` (50 MiB) use `collect_artifacts`; larger files stream via `export_file`.
- Path escape in manifest is refused and never reads outside workspace or writes outside `<data_dir>/auto-artifacts/<run_id>/`.
- Missing manifest, invalid manifest JSON, missing file, or unaddressed `AutoEvidenceRequest` produces `not_provided` items without failing the run.
- Agent-reported `failed` status passes through unchanged without failing the run.
- `in_git: false` deliverables (weights, datasets) stay under `<data_dir>/auto-artifacts/<run_id>/deliverables/` and are recorded by host-computed SHA-256 digest.
- Each item maps to `completion::CheckRun` with `executor = "agent:<harness>"`, `required = false`, `kind = UserTesting` for `Video`/`Screenshot`, `Deterministic` for command-backed items, `Scrutiny` otherwise, and `status`: `passed -> Passed`, `failed -> Failed`, `not_run | not_provided -> Skipped`.
- No Auto run ever emits `CompletionVerdict::Verified` or mutates `completion_allows_ready`.

### 5. Run loop and delivery
- Both `Direct` and `Orchestrator` execution modes run end-to-end inside the prepared sandbox with zero prompts after approval.
- Wall-clock stop enforces `max_wall_clock_secs`, stops execution, still collects available evidence/toolchain ledger, and tears down the VM.
- Cancel stops the active executor/subagents, tears down the VM immediately, and leaves no VM, process, or run lock behind.
- Goals with no repository (`new_project`, `research_document`, or absent `local_repo`) initialize a local git repository under the workspace root; publishing to GitHub stays a user action.
- Code/text deliverables export strictly on the task branch (`bridge/auto-...`). Never pushes to `main` or the default branch; never auto-merges. `git_gateway` refuses non-task-branch pushes.
- PR body includes the evidence summary, "reported by agent" label, toolchain ledger summary/flags, and `in_git: false` deliverable digests. Agent-written commit subjects are safely escaped in code spans.
- A follow-up reply in the same chat resumes on the same task branch and cached snapshot digest, updating the existing PR and evidence bundle.
- Secrets are scrubbed by `Redactor` from exec logs and text evidence.

## Unit Tests

- `bridge-protocol`:
  - `auto::tests::auto_goal_spec_round_trips_all_variants` - serializes and deserializes all `AutoGoalKind`, `DeliverableKind`, `EvidenceKind`, `GpuKind`, `AutoGoalSpec`, `SandboxCapabilities`, and camelCase keys.
  - `sessions::tests::auto_plan_proposal_round_trip` - verifies `AutoPlanProposal` carries `goalSpec` and omits `verificationChecklist`.
  - `tsgen` generated-artifact drift tests - verifies `docs/protocol/schemas/` and `src/protocol/generated/protocol.ts` match Rust definitions.
  - `handshake` version tests - verifies minor `1.89` rules.
- `bridge-core::factory::sandbox` & `sandbox_service`:
  - GPU request on CPU-only provider fails with `sandbox.gpu_unavailable` before `prepare`.
  - Oversized CPU/memory/disk request fails with `sandbox.resources_unavailable`.
  - `LocalWorktreeSandboxProvider::export_file` streams a file (>50 MiB tested in evidence/sandbox tests), hashes on host, scrubs secrets, rejects `..`/symlinks/over-`max_bytes`.
  - `MicrosandboxProvider::prepare` applies `TaskSpec.resources` (`--cpus`, `--memory`, `--max-duration`).
  - `MicrosandboxProvider::export_file` copies via staging, streams scrub+hash to `dest`, removes staging.
  - `git_gateway` refuses non-task-branch pushes (including `refs/heads/main`).
- `bridge-core::auto::toolchain_tests`:
  - Inventory diff parsing for `dpkg`, `apk`, `pip`/`uv`, `npm -g`, `cargo`, `conda`, and new `PATH` executables.
  - Informational flags: `recently_published` (<14 days vs >=14 days), `registry_unknown` (404), `raw_url_install`, `piped_shell_install`.
  - apt + pip + release URL binary scenario records all three and flags the URL install without blocking.
  - Canonical `ledger_digest` determinism and `snapshot_cache_digest` calculation.
- `bridge-core::auto::evidence_tests`:
  - Valid manifest parsing and host-computed SHA-256 in `evidence-manifest.json`.
  - Path escape (`../secret`, `/etc/passwd`, backslash, NUL) refused without reading outside workspace or writing outside `<data_dir>/auto-artifacts/<run_id>/`.
  - Missing file, missing manifest, invalid manifest JSON, and unaddressed request become `not_provided` without failing the run.
  - Agent-reported `failed` item passes through unchanged without failing the run.
  - Oversized file (>50 MiB) streams via `export_file` and matches host-computed SHA-256.
  - `in_git: false` deliverable exported by digest outside git.
  - Secret values in text evidence scrubbed via `Redactor`.
  - Status-to-`CheckStatus` and kind-to-`EvalKind` mapping; `executor` uses `agent:<harness>`; `required == false`.
  - No `CompletionVerdict::Verified` produced; `completion_allows_ready` remains unchanged (`false`).
- `bridge-core::auto::runner_tests`:
  - Direct end-to-end with fake `SandboxProvider` and stub harness reaches PR delivery with zero prompts and evidence summary in PR body.
  - Orchestrator end-to-end with fake `SandboxProvider` and stub orchestrator delegates and reaches PR delivery with zero prompts.
  - Run with agent-reported `failed` item or no manifest still finishes and opens PR with reported failure / `not_provided`.
  - GPU request fails preflight with `sandbox.gpu_unavailable` and invokes zero `prepare` calls.
  - Wall-clock timeout stops execution, collects available evidence, and tears down VM.
  - Cancel stops execution, tears down VM, leaves no live sandbox or run lock in `AutoRunRegistry`.
  - Local-only goal (`new_project`, `research_document`) creates local git repo under workspace root without pushing to GitHub.
  - Follow-up reply resumes on the same branch and cached snapshot digest, updates PR and evidence bundle.
  - Run lock prevents concurrent duplicate runs on the same session and releases on drop/error.
  - `auto_run.rs` tests for `goal_spec` defaults per goal kind, editing via `revise_plan`, and legacy DB row decode.
- Frontend (`vitest`):
  - `src/components/AutoPlanCard.test.tsx` renders typed evidence requests, kind badges, hints, resource request, and legacy checklist fallback.
  - `src/transcript/harnessBranchGate.test.ts` passes with zero harness-id branching.

## Integration / Functional Tests

- `bridge-core`: `auto_gate` integration test verifies approval prompt contains goal, approved steps, and typed evidence request criteria, and nothing launches before approval.
- `bridge-core`: SQLite persistence round-trip for `auto_plan_proposals.goal_spec_json` and `auto_runs` table (including resume lookup by `session_id`).
- `bridge-core`: `cancel_with_events` triggers active sandbox cancellation in `AutoRunRegistry` alongside DB state transition.
- `bridged` and `bridge-deck` compilation checks against updated `AutoPlanProposal`.

## Smoke Tests

- `cargo test --manifest-path src-tauri/Cargo.toml -p bridge-protocol --locked`
- `cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core --lib --locked -- auto:: auto_run:: auto_gate sandbox`
- `bun run build` (`tsc -b && vite build`)
- `vitest run src/components/AutoPlanCard.test.tsx src/transcript/`

## E2E Tests

- Live, `#[ignore]`, behind `BRIDGE_FACTORY_LIVE_MSB=1` in `src-tauri/bridge-core/src/auto/live_msb_tests.rs`:
  - `live_msb_trains_sklearn_model_and_writes_metrics_evidence`: prepares msb VM with `EgressPolicy::guardrail()`, installs `scikit-learn`, trains a tiny model, writes `.bridge/evidence/manifest.json` + `results/metrics.json`, verifies toolchain ledger and host-hashed `evidence-manifest.json`.
  - `live_msb_builds_latex_document_and_citation_report`: prepares msb VM, installs lightweight TeX/PDF tooling (or compiles a LaTeX doc), writes PDF + citation report manifest, verifies collected artifacts and SHA-256 digests on host.
  - Run manually with: `BRIDGE_FACTORY_LIVE_MSB=1 cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core --lib -- --ignored auto::live_msb_tests`

## Manual / cURL Tests

N/A - no standalone HTTP endpoint is added in this change. Reviewers can verify protocol artifact sync with:
```bash
cargo run --manifest-path src-tauri/Cargo.toml -p bridge-protocol --bin generate-protocol-artifacts
git diff --exit-code docs/protocol/schemas src/protocol/generated/protocol.ts
```
