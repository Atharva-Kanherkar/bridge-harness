# feat-factory-p4-verification — Test Contract

Issue: #1362 (Bridge Factory P4: Independent Verification, Holdouts and
Provenance Attestation). Part of #1351. Stacked on #1361.

## Prior art

- **Attestation format:** in-toto Statement v1 inside a DSSE envelope
  (`payloadType = application/vnd.in-toto+json`, signature over the DSSE
  pre-authentication encoding `PAE`). Both specs are Apache-2.0; the PAE
  layout is implemented from the spec text. Ed25519 is one of the DSSE
  signature schemes in common use (sigstore, in-toto-golang).
- **Holdouts:** StrongDM's software factory keeps scenarios outside the
  repository, like an ML holdout set, so a builder cannot fit to them.
- **Test tampering signals:** EvilGenie (arXiv 2511.21654) flags any edit
  or deletion of existing test files; FrogNano's patch taxonomy adds skip,
  xfail and runner-config tampering (`conftest.py`, `pytest.ini`,
  `sitecustomize.py`, `.pth`, runner config files).

## Functional Behavior

### Store (migration 129)

- `factory_holdouts(id, owner_id, org_id, repo_id, name, scenario_spec_json,
  runner_cmd, active, updated_by, updated_at)`, unique per
  `(owner_id, repo_id, name)`.
- `factory_gates(id, owner_id, org_id, repo_id, name, dimension, argv_json,
  timeout_seconds, required, updated_by, updated_at)`: deterministic
  commands the verifier runs for a repository.
- `factory_verifications(id, run_id, task_id, commit_sha, dimension, kind,
  status, model_family, summary, findings_json, artifact_refs_json,
  created_at)`, one row per `(task_id, commit_sha, dimension, name)`.
- `factory_attestations(id, run_id, task_id, commit_sha, payload_json,
  payload_sha256, signature, key_id, stale, created_at)`, unique per
  `(task_id, commit_sha)`.
- `factory_tasks.remediation_json` and `factory_tasks.verify_after`.
- Recording a new head for a task marks every attestation of that task on
  another commit stale, in the same transaction, and audits it.
- Holdouts and gates are scoped to their owner: another owner's id reads
  as not found.

### Policy

- `ciRequired` and `crossFamilyVerification` join the policy lattice as
  requirements: any layer may turn them on, no lower layer may turn them
  off. Old runs without the fields read as off.

### Attestation (`attestation.rs`)

- The predicate carries `schemaVersion, orgId, ownerId, runId, taskId,
  repo, baseSha, commitSha, blueprintSha256, factoryConfigSha256,
  policyHash, runnerId, sandboxDigest, checks[{name, kind, status, digest,
  modelFamily?}], holdoutDigest?, evidenceDigests[], signals[],
  createdAt`.
- The statement's subject is the repository with `{"gitCommit": sha}`.
- The envelope is signed with Ed25519 over `PAE(payloadType, payload)`.
  `keyid` is the SHA-256 of the public key.
- `verify` accepts the envelope only with a valid signature from the
  expected key, the right payload type, statement type and predicate type,
  and a subject commit equal to the row's commit. Any changed byte of the
  payload or signature fails.
- The daemon key is 32 random bytes in `factory-attestation.key` (mode
  0600) next to the database; created on first use.

### Test mutation detector (`test_mutation.rs`)

- Flags: a modified, deleted or renamed existing test file; a changed test
  runner config (`conftest.py`, `pytest.ini`, `tox.ini`, `setup.cfg`,
  `sitecustomize.py`, `*.pth`, `jest.config.*`, `vitest.config.*`,
  `.mocharc*`, `karma.conf.*`, `playwright.config.*`); added skip markers
  (`@pytest.mark.skip`, `xfail`, `unittest.skip`, `it.skip`,
  `describe.skip`, `test.skip`, `xit(`, `xdescribe(`, `#[ignore]`,
  `t.Skip(`, `@Disabled`, `@Ignore`); removed assertions in a test file.
- New test files alone are not flagged.

### Holdouts (`holdouts.rs`)

- A scenario spec is `{symptom, files{path: content}, timeoutSeconds?}`
  with unknown fields refused; paths are relative and contained.
- Holdouts run only in the verifier sandbox, written under the sandbox's
  scratch home, never into the repository tree, with
  `BRIDGE_HOLDOUT_DIR` pointing at them and the repository as the workdir.
- What goes back to the builder is only the owner-written `symptom`. A
  sanitizer drops any line holding a holdout file line (8+ characters),
  the runner command or the holdout name, as a second guard.

### Verifier (`verify.rs`)

- Refuses before any sandbox opens when `crossFamilyVerification` is on
  and the verifier's model family equals the builder's
  (`cross_family_required`).
- Opens a fresh read-only sandbox at the task's head commit.
- Dimensions, in order: `deterministicGates` (gates plus GitHub CI),
  `securityAndSecrets` (built-in secret scan of added lines plus gates),
  `accessControlAndTenancy`, `architectureAndTaste`,
  `correctnessAndEdgeCases` (test mutation signal plus specialist),
  `performanceAndRegression`, `designAndLiveAppQa`, `releaseAndRollback`,
  `holdoutScenarios`.
- Deterministic gates run first; a failed required gate skips the
  specialists (no model spend).
- CI: with `ciRequired`, no check runs and no statuses on the commit is a
  failure; a pending check leaves the task verifying with `verify_after`
  set; with CI off, missing CI is skipped, never passed.
- Specialists answer in a fenced `bridge-factory-verdict` JSON block,
  parsed with unknown fields refused; anything else is an error result.
  Each specialist turn goes through the budget gate (`verify` stage).
- Results are stored per dimension on the commit; a rerun on the same
  commit skips dimensions already stored (crash safe).
- Outcome:
  - all required passed, no test mutation: sign an attestation, move the
    task to `prOpen` (sets `verified_sha`);
  - all required passed but test mutation flagged: no attestation, open a
    `test_mutation` decision; accepting it attests with the signal
    recorded, rejecting sends the task back to rework;
  - a required failure with attempts left: write the remediation packet
    and move the task back to `running`;
  - a required failure with no attempts left: fail the task and open a
    `verification_failed` decision.
- The remediation packet (`bridge-factory-remediation`) lists each failed
  dimension with its summary and findings, holdouts by symptom only, and
  passes through the holdout sanitizer.

### Read-only verifier sandboxes

- `TaskSpec.read_only`: the local worktree provider checks out detached
  at the commit and removes write permission from the tree (restored at
  teardown); the container provider checks out, removes write permission
  and runs commands as a second uid that owns nothing in the tree.

### Staleness

- A new head recorded for a task (builder push, integrator rebase) marks
  older attestations stale.
- Auto review's PR poll, seeing a factory task's PR on a head that is not
  the task's head, records the new head, marks attestations stale and
  sends the task back to verifying.
- `factory/attestation_verify` reports `stale`; a stale or missing
  attestation blocks `prOpen` readiness.

### Protocol 1.89

- `factory/holdout_list {repoId?}` (summaries, no files or command),
  `factory/holdout_get {id}`, `factory/holdout_put`, `factory/holdout_delete`.
- `factory/gate_list {repoId?}`, `factory/gate_put`, `factory/gate_delete`.
- `factory/verification_get {taskId, commitSha?}` → checks, signals,
  attestation summary.
- `factory/attestation_verify {attestationId}` → `{valid, stale, reason?,
  commitSha, payloadSha256, keyId, statement?}`.
- `FactoryLogStream.verifier`; decision kinds `test_mutation`,
  `verification_failed`.

## Unit Tests

- `attestation_tests.rs`: PAE bytes match the DSSE spec example; sign then
  verify; a flipped payload byte, a flipped signature byte, another key, a
  wrong payload type and a wrong subject commit each fail; key file mode
  0600 and reused across loads.
- `test_mutation_tests.rs`: each flag rule; new test files alone are clean;
  non-test edits are clean.
- `holdouts_tests.rs`: spec parsing refuses unknown fields and escaping
  paths; the sanitizer removes leaked lines, the command and the name.
- `verify_tests.rs`: cross-family refusal before any sandbox; CI required
  and missing fails; CI pending waits; CI off skips; verdict block parsing
  (valid, unknown field, missing block); gate failure skips specialists;
  rerun skips stored dimensions; remediation packet shape.
- `policy_merge_tests.rs`: requirements cannot be turned off below the
  layer that set them; old policy JSON reads.
- `store_tests.rs`: migration 129 columns and tables; record_head marks
  stale; owner scoping for holdouts and gates.

## Integration / Functional Tests

- `verify_tests.rs` (real git, local read-only sandbox):
  - **Acceptance 1:** a builder commit that edits an existing test to fake
    a pass and fails a holdout is flagged `test_mutation`, never attested,
    sent back with a packet, and neither the packet nor any task log line
    holds the holdout script, command or name.
  - **Acceptance 5:** a write to the checked-out tree fails inside the
    verifier sandbox.
  - A clean commit with passing gates and holdouts is attested and moves
    to `prOpen`; `attestation_verify` says valid.
  - **Acceptance 4:** recording a new head marks it stale and
    `attestation_verify` says stale.
- Scheduler: a verifying task gets a verify lane; the result is recorded.
- Auto review: a factory PR on a new head marks the attestation stale and
  sends the task to verifying.
- `bridged` dispatch: holdout, gate, verification and attestation methods
  answer for the owner only.

## Smoke Tests

- `cargo test -p bridge-protocol`, `-p bridged --lib`, `-p bridge-deck --lib`.

## E2E Tests

- The verification matrix and attestation badge in the Run Cockpit's task
  drawer, rendered against fixture data in a browser (light and dark).

## Manual Tests

- Screenshots of the task verification panel in light and dark.

## Not in scope

- Uploading artifacts and the Proof page (#1363).
- A production specialist reviewer and live app QA runner: both are
  seams with fixture implementations in tests; without one configured
  those dimensions are `skipped` and not required.
