# Factory microsandbox provider: test contract

Locked before implementation. Branch `feat/factory-microsandbox`.

A Factory task can run in a local microVM (microsandbox's `msb`) on Apple
Silicon or Linux with KVM. The VM has root and open internet; the edge
refuses private networks, the host and cloud metadata; no GitHub token or
model key enters it; the task branch comes back as a git bundle.

## Design decisions locked before code

- The provider drives the `msb` CLI. The `microsandbox` crate cannot link
  into bridge-core (its sqlx and Bridge's rusqlite need different
  `libsqlite3-sys` versions, and Cargo allows one `links = "sqlite3"`).
- `msb` comes from `BRIDGE_FACTORY_MSB_BIN` (a path or a name on PATH), else
  `msb` on PATH. Every call runs with a cleared environment plus `PATH`,
  `HOME`, `TMPDIR`, a Bridge-owned `MSB_HOME` and an empty Bridge-owned
  `DOCKER_CONFIG`. The person's Docker credential helper is never run (it
  hangs without Docker Desktop and would hand out personal registry logins).
- Auto order: `microsandbox`, `container`, `e2b`, `localWorktree`.
  `microsandbox` is admitted at every tier, solo or org.
- Egress:
  - guardrail: `--net public --net-rule deny@meta`, plus
    `--net-rule allow@<cidr>` for each private network the policy opens;
  - allowlist with rules: `--net none --net-rule allow@dns` plus
    `--net-rule allow@<host>:tcp:<port>` per rule (`*.example.com` kept as
    is) and `--tls-intercept` (msb enforces domain rules only with it);
  - allowlist with no rules and no private networks: `--no-net`.
- Injected secrets: `ScopedSecretGrant::injected` holds `{ env, value,
  hosts }`. microsandbox passes each as `--secret ENV@host[,host]` with the
  value only in the `msb create` process environment, never in argv. The
  container, E2B and local worktree providers refuse a grant with injected
  secrets (`secret_injection_unsupported`): they would have to put the value
  inside. A secret's env name must be shaped like an env var and not
  reserved; hosts must be valid host rules without ports.
- A GitHub token in the grant is refused (`token_not_allowed`).
- The repository goes in and the branch comes out as git bundles, exactly as
  for E2B: a seed failure removes the VM.
- Every VM gets `--max-duration` so a crashed Bridge cannot leave one running
  forever, and a `bridge-factory` label.

## Functional behavior

- `preflight`:
  - unavailable with `msb_found` false when no msb is found;
  - unavailable on an unsupported host (`host_supported`, for example an
    Intel Mac);
  - unavailable when `msb doctor` fails, with its output in the detail;
  - otherwise available, `vm_isolated: true`, `egress_enforced: true`, and
    `version` from `msb --version`.
- `prepare` refuses a missing local repository, a bad base ref, a GitHub
  token and malformed injected secrets before any VM exists.
- `prepare` creates the VM, copies in the base bundle, and leaves
  `/workspace` on the task branch at the base commit with a committer
  identity set. If any seed step fails, the VM is removed and the error says
  which step failed, with the injected secret values scrubbed.
- `exec` runs in `/workspace` (or a validated subdirectory) with the spec's
  env as `-e` flags and the spec's timeout. Exit codes pass through, and a
  timeout is reported as `timed_out`. Output is scrubbed of injected secret
  values.
- `collect_artifacts` validates paths, copies each file out with `msb cp`,
  enforces the per-file and per-call caps, and scrubs.
- `export_branch`: with no new commits it reports `commits: 0` and writes no
  ref. Otherwise it fetches only `refs/heads/<branch>` into the source with
  `fetch.fsckObjects` on and hooks off, and reports the commit count.
- `teardown` runs `msb rm -f`, succeeds on an unknown or already-removed
  sandbox, and forgets the handle.
- Preflight RPC: `microsandbox` appears in `providers` and can be
  `recommended`.

## Tests

- `sandbox_microsandbox_tests.rs`, with a fake `msb` that maps the guest's
  `/workspace` and `/var/lib/bridge` to host directories and runs the real
  git commands:
  - the environment is isolated (`MSB_HOME`, `DOCKER_CONFIG`, no inherited
    variables) and secret values are never in argv;
  - the egress mapping for guardrail, guardrail plus private, an allowlist
    and an empty allowlist;
  - the bundle round trip: commit in the VM, export, branch in the source;
  - zero commits writes no ref;
  - a seed failure removes the VM;
  - output and artifacts are scrubbed;
  - timeouts are reported;
  - teardown is idempotent;
  - preflight in each state.
- `sandbox_tests.rs`, `sandbox_e2b_tests.rs`, `sandbox_container_tests.rs`:
  injected secrets are refused.
- `sandbox_service_tests.rs`: auto order with microsandbox available (it
  wins over a running engine and E2B) and unavailable (falls through); the
  refusal names how to install it.
- `admission_tests.rs`: microsandbox at every tier, solo or org.
- `live_microsandbox_runs_an_agent_and_returns_its_branch` (ignored, run with
  `BRIDGE_FACTORY_LIVE_MSB=1 -- --ignored --nocapture` on a Mac with msb and
  a Claude login). Auto selection picks microsandbox for an L3 run. Claude
  Code inside the VM fixes a failing test and commits. Its OAuth token goes
  in only as an injected secret for `api.anthropic.com`, and inside the VM
  the variable holds a placeholder. The VM cannot reach a listener on the
  host or cloud metadata. The branch is exported and its tests pass on the
  host.
- Mutation-test the provider's egress mapping and secret validation (new
  security gates). Fuzzing is not needed: the provider parses only `msb`'s
  version line and exit codes, not untrusted structured input.

## Review amendments

Locked after the adversarial review, before the fixes. Each item gets a test
that fails without its fix.

- Egress:
  - IPv6 networks go to msb in brackets (`allow@[fc00::/7]`); msb splits an
    unbracketed rule on `:`.
  - Both modes deny `host` and every metadata address Bridge classifies
    (`meta`, `100.100.100.200/32`, `192.0.0.192/32`, `[fd00:ec2::254/128]`)
    before any `allow@` rule. msb's `meta` group is only 169.254.169.254,
    and explicit rules run before the profile, first match wins.
  - An allowlist intercepts TLS only when it has host rules, and then
    passes `--tls-intercept-port` for every distinct port (an explicit port
    list replaces msb's default 443).
- Concurrency: the live map holds `Arc<LiveVm>` and no `msb` call runs under
  its lock, so a long exec never blocks another task, `prepare`, `teardown`
  or `live_ids`.
- Artifacts: a path must resolve to itself (`readlink -f`), so a symlinked
  parent cannot point outside the workspace. A failed `stat` or `readlink`
  run is a runtime error, a missing or non-regular file is
  `invalid_artifact_path`. The call cap is checked against the bytes
  actually copied; a copied file is checked with `symlink_metadata` and read
  through a bounded reader; nothing is left in staging on failure.
- Errors: stderr is scrubbed in full before it is shortened, everywhere
  (create, setup, copy, remove). A timed-out `msb create` says so.
- Timeouts: an exec past its deadline is reported `timed_out` even when
  msb's timeout line was cut off by the output cap; deadlines saturate.
- State: msb state lives under `~/.bridge/msb/<6>` with `MSB_HOME` at `m`
  and `DOCKER_CONFIG` at `d`, all `0700`; the empty Docker config is created
  without truncating. Preflight fails `socket_path` when msb's longest
  socket path would not fit the platform's `sun_path`.
- `msb create` takes the image after `--`, and the attestation records the
  image's digest from `msb image inspect` when msb reports one.
- `export_branch`: a missing branch is `branch_missing`; a head must be a
  40- or 64-character lowercase hex id; the bundle directory is recreated
  before bundling and the in-VM and staged bundles are removed on every
  path; a branch reset to the base's ancestor reports zero commits.
- `parse_version` reads only the first line and needs a dotted version that
  starts with a digit.
- Injected secrets: names also may not steer TLS, the resolver, temp
  directories, the shell or the VM runtime (`OPENSSL_*`, `XDG_*`, `KRUN_*`,
  `LIBKRUN_*`, `MALLOC_*`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`,
  `HOSTALIASES`, `RES_OPTIONS`, `LOCALDOMAIN`, `GCONV_PATH`, `ENV`,
  `BASH_ENV`, `IFS`, `TMP`, `TEMP`, `TZDIR`); values hold no control
  characters; hosts must already be canonical (lowercase, trimmed, no
  trailing dot).
- Bundles: `write_base_bundle` removes a partial bundle on every failure,
  and both bundle helpers allow 600 s. `fetch_bundled_branch` fetches into a
  temporary ref, checks it is `head`, and only then moves the task branch; a
  failed commit count is an error.
- Discovery: a provider that found no `msb` looks again on the next
  preflight or prepare, so installing it needs no restart.
- Live test: teardown runs from a guard even when an assertion fails; the
  metadata probe must fail to connect (`000`), and a placeholder sent to
  another host is refused.
