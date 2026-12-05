# feat-factory-p5-evidence-vault — Test Contract

Issue: #1363 (Bridge Factory P5: Evidence Vault & Proof Surface). Part of
#1351. Stacked on #1362.

## Prior art

- **Signed, short-lived links:** Cloudflare's Workers "Sign requests"
  recipe: HMAC-SHA256 over the path and an expiry, checked with
  `crypto.subtle.verify` (constant time), 403 on a bad MAC. Implemented
  from the recipe's description, not copied.
- **Retention:** R2 object lifecycle rules expire objects by key prefix, so
  the retention class is part of the key (`ttl-30/`, `ttl-90/`,
  `ttl-365/`). Lifecycle deletion lags up to a day, so reads check the
  object's own `expiresAt` and answer 410, and a daily cron deletes what
  lifecycle has not.
- **Secret detectors:** Bridge's own `secret_interception` (gitleaks-style
  vendor patterns) plus the values the sandbox issued (`Redactor`).
  High-entropy strings follow detect-secrets' `HighEntropyString` idea
  (Shannon entropy over the base64 alphabet, limit 4.5), restricted to
  tokens of 32+ characters that mix letters and digits, so commit SHAs and
  digests (hex) never trip it.
- **PII:** Presidio's recognizer set as the model: email addresses, US
  SSNs (area/group/serial validity), and 13 to 19 digit card numbers that
  pass the Luhn check.
- **Local encryption:** AES-256-GCM (`ring`), a random 96-bit nonce per
  object, the object's SHA-256 as associated data, the key in a 0600 file
  next to the database (as the attestation key).

## Functional Behavior

### Scrubber (`evidence_scrub.rs`)

- Text artifacts (logs, JUnit/SAST XML, JSON traces, HAR, asciicast) are
  scrubbed before they are stored or uploaded:
  - every known credential value (sandbox proxy password, its Basic form,
    the GitHub token) becomes `[redacted]`;
  - every `secret_interception` match becomes `[redacted:<detector>]`;
  - emails, valid SSNs and Luhn-valid card numbers become
    `[redacted:email]`, `[redacted:ssn]`, `[redacted:card]`;
  - high-entropy tokens become `[redacted:entropy]`.
- The scrubbed text is scanned again; anything still matching refuses the
  artifact (`evidence_unscrubbed`).
- Binary artifacts (PNG, WebM, MP4, ZIP) cannot be redacted in place: their
  bytes are scanned as text (metadata, embedded strings); any known value
  or detector hit refuses the artifact. Clean binaries are stored as is.
- The result reports what was redacted by kind and count, never the values.

### Local vault (`evidence_vault.rs`, migration 130)

- `factory_evidence(id, owner_id, org_id, run_id, task_id, commit_sha,
  kind, name, content_type, sha256, size, redactions_json, backend,
  remote_state, expires_at, created_at)`, unique per
  `(task_id, commit_sha, sha256)`.
- `LocalEncryptedVault::put_scrubbed` scrubs, encrypts and writes
  `<data>/factory-evidence/<owner>/<sha256>.bin`, then records the row.
  The digest is of the scrubbed plaintext. Same bytes twice are one object.
- Reading decrypts and checks the digest; a tampered file fails.
- `purge_expired(now)` deletes rows and files past `expires_at`; reading an
  expired artifact answers `evidence_expired`.
- Retention comes from the run's policy `evidenceRetentionDays`
  (30, 90 or 365; default 30), a lattice minimum.
- Nothing is ever written to a git branch.
- Every artifact on a commit is bound into that commit's attestation:
  `evidenceDigests` lists their SHA-256, sorted.

### Verifier capture

- Each gate's full output (stdout and stderr) is stored as a `log`
  artifact on the commit, through the scrubber. The check's
  `artifactRefs` names it.

### Cloud vault (`cloud/src/evidence-vault.ts`)

- `PUT /v1/owners/:owner_id/evidence/:sha256` (registered device, write
  role): body up to 25 MiB, `content-type` from an allow list,
  `x-bridge-evidence-kind`. The body's SHA-256 must equal the path. Stored
  at `ttl-<days>/<owner>/<sha256>` with `expiresAt`, `orgId`, `kind`.
  Retention from the org policy `evidence_retention_days` (30, 90 or 365),
  30 for an owner outside an organization.
- `POST /v1/owners/:owner_id/evidence/:sha256/link` (any member): a link
  valid for at most 15 minutes, signed over owner, digest and expiry.
- `GET /v1/evidence/:owner_id/:sha256?exp=&sig=` (no token): 403 on a bad
  or missing signature, 410 when the link or the object expired, 404 when
  absent; otherwise the bytes with `cache-control: private, no-store`.
- Another organization's caller gets 404 on upload and link, as for an
  owner that does not exist.
- A daily cron deletes objects past `expiresAt`.

### Desktop upload

- With Bridge Cloud signed in, storing an artifact enqueues an
  `upload_evidence` outbox item; the worker uploads the scrubbed bytes
  (decrypted locally) and records `remote_state = uploaded`. Signed out, the
  artifact stays local (`remote_state = local`).

### Protocol 1.90

- `factory/proof_get {taskId, commitSha?}` → `{ task, commitSha?, checks,
  signals, attestation?, attestationValid?, stale, prHeadSha?, artifacts }`.
  `stale` is true when the attestation's commit is not the task's head.
- `factory/evidence_get {artifactId}` → `{ artifact, contentType,
  dataBase64 }` (up to 25 MiB), from the local vault.
- `factory/evidence_link {artifactId}` → `{ url, expiresAt }` for an
  uploaded artifact; `evidence_local_only` otherwise.

### PR body (`proof.rs`)

- `pr_body(...)` renders a reading guide, the nine-dimension risk matrix,
  the attestation badge (commit, key id) and the Proof link when one
  exists. It never embeds artifact bytes or a git URL to them.

### Proof page (`ProofAttestationPage.tsx`)

- The nine-dimension matrix, an artifact list with a viewer (images and
  video inline, text in a scrolling pane), the attestation badge, and a
  blocking banner when the attestation is stale (its commit is not the PR
  head).

## Unit Tests

- `evidence_scrub_tests.rs`: each detector redacts; known values redact;
  emails, valid SSNs and Luhn cards redact while invalid ones and commit
  SHAs stay; a binary with an embedded token is refused; a clean PNG passes;
  the report holds kinds and counts only.
- `evidence_vault_tests.rs`: round trip; dedupe; tamper detection; expiry
  and purge; owner scoping; key file 0600.
- `proof_tests.rs`: PR body sections; no artifact bytes; stale wording.
- Cloud `evidence-vault.test.ts`: upload digest mismatch 400; link signing
  and expiry; tampered signature 403; cross-org 404; expired 410; cron
  purge; retention from policy.
- `ProofAttestationPage.test.tsx`: matrix, media switching, stale banner.

## Integration / Functional Tests

- **Acceptance 1:** a verify pass with a gate stores its log in the vault,
  the check names it, the attestation binds its digest, and no git ref is
  created in the repository.
- **Acceptance 2:** a gate that prints a seeded proxy secret, a JWT, an
  email and a card number stores none of them; the vault file decrypts to
  the redacted text.
- **Acceptance 3:** cross-org upload, link and fetch are refused (cloud
  tests, miniflare R2).
- **Acceptance 4:** the Proof page shows the matrix, media and badge, and
  the stale banner when the head moved.
- **Acceptance 5:** expired objects are purged and answer 410 (cloud) or
  `evidence_expired` (local).
- Desktop upload through the outbox against a fake cloud server.
- `bridged` dispatch: proof and evidence methods answer for the owner only.

## Smoke Tests

- `cargo test -p bridge-protocol`, `-p bridged --lib`, `-p bridge-deck --lib`.
- `cd cloud && npm test && npm run typecheck && npm run lint`.

## E2E Tests

- Proof page rendered in Playwright WebKit against fixture data, light and
  dark.
- `bridge exec` against a scratch data dir: `factory/proof_get` and
  `factory/evidence_get` answer.

## Manual Tests

- `wrangler r2 bucket lifecycle add` rules for the three prefixes are in
  `cloud/README.md`.

## Not in scope

- BYO-S3/GCS buckets (the cloud stores in R2 only), the admin console's
  retention setting (#1365), shared inbox and analytics (#1364).
- Mutation testing and fuzzing.
