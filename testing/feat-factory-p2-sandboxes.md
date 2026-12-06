# Factory Plug-and-Play Sandboxes

Bridge Factory delegates sandbox execution to plug-and-play external and
harness-native runtimes rather than maintaining a custom container engine or
local HTTP egress proxy in Rust.

## Goal: guardrails, not a bunker

- **Do not reinvent sandbox engines.** Bridge keeps only the thin control
  plane (`SandboxProvider` trait, output/artifact `Redactor`, `EgressPolicy`
  SSRF guardrails, branch-scoped `git_gateway` / `git_tokens`, and admission
  policy) and plugs in off-the-shelf runtimes for actual isolation.
- **Public internet by default (`EgressPolicy::guardrail()`).** Web search,
  documentation lookups, and package installs work out of the box while cloud
  metadata (`169.254.169.254`, `fd00:ec2::254`), loopback, link-local,
  reserved, and unopened private networks remain blocked. Strict allowlist
  mode (`EgressPolicy::parse(...)`) remains available for locked-down policies.
- **Plug-and-play auto mode (`SandboxService::select_for_auto`).** Picks the
  strongest available and admitted provider automatically (or honors
  `BRIDGE_FACTORY_SANDBOX_PROVIDER`):
  1. **`e2b`** (`factory/sandbox_e2b.rs`) — E2B Firecracker microVMs (hosted at
     `https://api.e2b.app` via `E2B_API_KEY`, or self-hosted / Bridge-hosted
     via `E2B_API_URL` and `E2B_DOMAIN`).
  2. **`sandboxRuntime`** (`factory/sandbox_srt.rs`) — Anthropic's open-source
     `@anthropic-ai/sandbox-runtime` (`srt`, Apache-2.0), providing macOS
     Seatbelt and Linux bubblewrap workspace write boundaries and sensitive
     credential `denyRead` guardrails with zero Docker required.
  3. **`harnessNative`** (`factory/sandbox_harness.rs`) — Isolates each task in
     a detached git worktree and delegates runtime sandboxing to the agent
     harness itself (Claude Code, Codex, OpenCode). Always works locally with
     zero extra installs.
  4. **`localWorktree`** (`factory/sandbox.rs`) — Plain host git worktree
     opt-in for L0/L1 runs.

## Protocol (`factory/sandbox_preflight`)

- Request: `{ provider?: "e2b" | "sandboxRuntime" | "harnessNative" | "localWorktree", runId?: string }`
- Response: `{ providers, recommended?, githubApp, liveSandboxes }`
- `recommended` reports the provider auto mode selects for the host (and for
  `runId`'s admission policy when provided). Nothing is audited.

## Admission (`factory/admission.rs`)

- `e2b` and `sandboxRuntime` are admitted at every autonomy tier (L0–L4), both
  solo and under an organization.
- `harnessNative` is admitted for solo auto mode at every tier (L0–L4); under
  an organization it requires an explicit locked-org grant (otherwise use
  `e2b` or `sandboxRuntime`).
- `localWorktree` stays restricted to L0 and L1 (and org-granted when under an
  organization).

## Automated tests

- `factory/sandbox_e2b.rs`: E2B preflight, secret redaction (API key and envd
  access token), Connect-RPC `process.Process/Start` stream decoding, artifact
  collection and byte limits, idempotent teardown, and self-hosted env overrides.
- `factory/sandbox_srt.rs`: `srt` preflight, guardrail vs allowlist settings
  JSON generation, exec wrapping, scrubbing, and settings cleanup on teardown.
- `factory/sandbox_harness.rs`: harness-native worktree lifecycle, secret
  redaction, artifact collection, and idempotent teardown.
- `factory/sandbox_service_tests.rs`: plug-and-play auto-mode priority
  (`e2b` -> `sandboxRuntime` -> `harnessNative`), `BRIDGE_FACTORY_SANDBOX_PROVIDER`
  override, and org admission filtering.
- `factory/egress_tests.rs`: guardrail mode allowing public internet while
  blocking metadata, loopback, and unopened private networks, plus strict
  allowlist tests.
- `factory/admission_tests.rs`: tier, org, and credential admission across all
  four providers.
- `bridged/src/dispatch.rs`: `factory/sandbox_preflight` RPC dispatch,
  `recommended` auto-mode reporting, and zero-audit preflight behavior.
