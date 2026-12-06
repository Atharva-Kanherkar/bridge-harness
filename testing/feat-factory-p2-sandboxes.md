# feat-factory-p2-sandboxes — Test Contract

Bridge Factory P2: zero-trust ephemeral sandboxes. Issue #1360, 2 of 8 under
epic #1351, after #1359 (merged as #1368).

Every Factory task gets an isolated place to run: a container with no host
mounts, no route to the network except through Bridge, and no real secret
inside it. Bridge holds the GitHub token, checks every push names the task's
own branch, and refuses any outbound connection that is not on the declared
list. Models propose; Rust decides what a sandbox may reach.

## Design decisions locked before code

- **Egress is enforced outside the sandbox.** The task container sits on its
  own `--internal` network, which has no route out. Its only peer is a
  forwarder sidecar that relays TCP to Bridge's egress proxy on the host.
  The proxy, in Rust, decides every connection. A direct connection to any
  address from the task container fails because there is no route, not
  because a rule matched.
- **The GitHub token never enters the sandbox.** Git inside the sandbox talks
  plain HTTP to Bridge's git gateway (the same proxy port, path `/git/...`).
  The gateway checks the repository and every ref a push updates, then
  forwards the call to GitHub with the ephemeral installation token added.
  GitHub App tokens cannot be scoped to a branch, so the branch scope is
  enforced here, by parsing the push's ref-update commands.
- **The sandbox's own pass is not a secret.** Each sandbox gets a random
  per-sandbox pass for the proxy and gateway. It grants only that sandbox's
  own egress policy, like `$BRIDGE_PROXY_PASS` today, and is still scrubbed
  from everything a sandbox returns.
- **Metadata addresses are a platform invariant.** `169.254.169.254`,
  `fd00:ec2::254` and all link-local, loopback, unspecified, multicast and
  reserved addresses are refused even if a policy lists them. RFC1918, CGNAT
  (`100.64/10`) and IPv6 ULA (`fc00::/7`) are refused unless the locked org
  policy lists a CIDR that covers them, for a staging twin.
- **Snapshot keys include the owner and the install recipe.** The issue's key
  is `(repo_id, lockfile_digest, base_image_digest)`. A snapshot holds
  private dependencies, so the owner is part of the key, and a changed
  install command must rebuild, so the recipe digest is too.
- **The provider layer does not write to the database.** Admission (which
  provider and credential a task may use) is the only P2 code that writes,
  and it writes audit events. Calling `prepare` for a task, and recording the
  sandbox on `factory_tasks.sandbox_id`, is P3's DAG runner (#1361).
- **GitHub App configuration comes from the environment for now**
  (`BRIDGE_FACTORY_GITHUB_APP_ID`, `BRIDGE_FACTORY_GITHUB_INSTALLATION_ID`,
  `BRIDGE_FACTORY_GITHUB_APP_KEY_FILE`). Org-managed configuration belongs
  to #1365 and #1233.

## Functional Behavior

### Egress policy (`factory/egress.rs`)

- A host rule is a lowercase ASCII hostname, optionally `*.` prefixed, with
  an optional `:port`. No port means 443. `*.example.com` matches
  `a.example.com` and `a.b.example.com`, never `example.com` itself.
  Non-ASCII, empty labels, labels over 63 chars, hosts over 253 chars, IP
  literals and bare `*` are refused when the policy is built.
- A connection is allowed only when the host matches a rule (name and port)
  and every address the host resolves to is allowed. One refused address
  refuses the whole connection, so a resolver cannot mix in an internal one.
- A destination given as an IP literal is allowed only when it is inside an
  org-permitted private CIDR. An org CIDR has no port list, so it opens
  every port but 0 in that network.
- Always refused, whatever the policy: `169.254.0.0/16` (metadata
  `169.254.169.254` included), `fe80::/10`, `fd00:ec2::254`, `127.0.0.0/8`,
  `::1`, `0.0.0.0/8`, `::`, `224.0.0.0/4`, `ff00::/8`, `240.0.0.0/4`,
  `255.255.255.255`. IPv4 addresses embedded in IPv6 (mapped `::ffff:a.b.c.d`,
  compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) are judged
  as the IPv4 address.
- Refused unless an org-permitted CIDR covers them: `10.0.0.0/8`,
  `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`.
- Each refusal has a stable code: `host_not_declared`, `port_not_declared`,
  `invalid_host`, `metadata_address`, `private_address`, `local_address`,
  `reserved_address`, `no_address`.

### Policy fields (`factory/policy_merge.rs`)

- New constraint fields: `allowLocalWorktree`, `allowConsumerSubscriptions`
  (bool grants) and `egressAllowPrivateCidrs` (list).
- A grant is undecided until a layer sets it. Once a layer sets it to
  `false`, a later layer setting `true` is a `loosening` error. A later
  `true` over `true` keeps the higher layer's provenance.
- `egressAllowPrivateCidrs` may only be introduced by the platform or
  locked-org layer. A later layer may narrow it to a subset; anything else
  is a `loosening` error. Each CIDR must parse and lie inside a private
  range; otherwise `invalid_cidr`.
- A policy with none of the new fields serializes, and hashes, exactly as
  it did in P1, so existing runs' `policy_hash` stays valid.

### Admission (`factory/admission.rs`)

- `local_worktree` is refused at autonomy tier L2 and above
  (`local_worktree_tier`).
- With an `org_id`, `local_worktree` is refused unless the locked org layer
  granted `allowLocalWorktree` (`local_worktree_org_disabled`). Without an
  org it is allowed at L0 and L1 unless a layer set the grant to `false`.
- The deployment credential policy (`credential_policy::admits`) applies to
  every task (`credential_policy_violation`).
- With an `org_id`, only an API key or a cloud-provider account is admitted,
  unless the locked org layer granted `allowConsumerSubscriptions`, which
  also admits a subscription (`consumer_subscription`). Signed-out and
  unknown credentials are refused (`credential_unverified`).
- A refusal appends a `sandbox_admission_refused` audit event (provider,
  tier, credential source and code) in its own transaction and returns the
  code. An admitted task writes nothing.

### Git scope and tokens (`factory/git_tokens.rs`, `factory/git_gateway.rs`)

- A task branch must start with `factory/` and pass git's ref-name rules (no
  `..`, `@{`, `//`, control characters, spaces, `~^:?*[\`, leading or
  trailing `/` or `.`, `.lock` suffix, at most 200 chars). `main`, `master`
  and `HEAD` can never be a task branch.
- A push's ref-update commands are parsed from the pkt-lines before the pack.
  Every command must update `refs/heads/<task branch>`. A delete (all-zero new
  id), any other ref, a malformed pkt-line, or a command list that never ends
  is refused before anything reaches GitHub (`ref_not_granted`,
  `ref_delete_refused`, `malformed_push`).
- The gateway serves only `info/refs?service=git-upload-pack|git-receive-pack`
  and `POST git-upload-pack|git-receive-pack` for the one granted repository
  (case-insensitive). Any other path or repository gets 404 and is never
  forwarded.
- Forwarded calls carry `Authorization: Basic x-access-token:<token>`. A
  request that already carries an `Authorization` header has it replaced,
  never forwarded.
- `GithubAppMinter` signs an RS256 app JWT (`iat` 60 s in the past, `exp`
  9 min ahead, `iss` app id) and requests an installation token limited to
  the one repository with `contents: write` and `metadata: read`. Revoke is
  `DELETE /installation/token`. Keys load from PKCS#1 or PKCS#8 PEM.
- `EphemeralToken`'s `Debug` never prints the value; the value is zeroized on
  drop.

### Egress proxy (`factory/egress_proxy.rs`)

- One listener serves `CONNECT host:port` (HTTPS tunnels) and `/git/...`
  (the gateway). Plain-HTTP proxying (`GET http://...`) is refused
  (`plain_http_refused`).
- `CONNECT` needs `Proxy-Authorization: Basic <sandbox id>:<pass>` and the
  gateway needs `Authorization` with the same pair. A missing pair gets 407
  or 401 with a challenge. A wrong pair is refused and never reveals which
  part was wrong. Passes are compared in constant time.
- The proxy resolves the host itself, checks every address, and connects to
  the checked address, so DNS cannot change the answer between check and
  connect.
- A refusal is `403` with `X-Bridge-Egress-Denied: <code>` and is recorded
  per sandbox (host, port, code, time). An allowed tunnel relays bytes both
  ways until either side closes or the idle timeout passes.
- Request heads over 16 KiB or 100 headers are refused (`431`). A head that
  does not arrive within the timeout closes the connection.
- Unregistering a sandbox ends its access immediately: new requests with its
  pass are refused.

### Sandbox contract (`factory/sandbox.rs`)

- `SandboxProvider`: `kind`, `preflight`, `snapshot_build`, `prepare`,
  `exec`, `collect_artifacts`, `teardown`, as in the issue.
- `ContainerSandboxProvider` (Docker or Podman, through a `ContainerCli`
  seam):
  - Every container it starts has `--cap-drop ALL`,
    `--security-opt no-new-privileges`, a pids and memory limit, a
    `dev.bridge.factory.sandbox` label, and no `-v`, `--mount`,
    `--volumes-from`, `--privileged`, `--pid host` or `--network host`.
  - The task container runs as uid 1000 on the sandbox's internal network,
    with `HTTPS_PROXY`/`HTTP_PROXY` pointing at the sidecar and no other
    environment Bridge did not set.
  - The repository arrives by `git fetch` through the gateway, never a mount.
  - Snapshots are images tagged by the key digest and labelled with it.
    `snapshot_build` reuses a labelled image (a hit) and builds otherwise.
    It builds on the sandbox network with egress limited to the recipe's
    registries. The base image must be pinned by `@sha256:` digest. The
    cache keeps the most recently used snapshots up to its capacity and
    removes the least recently used image beyond that, never one a live
    sandbox uses. `sandbox_digest` is the snapshot image id.
  - `teardown` removes the task container, the sidecar and the network,
    unregisters the proxy grant and revokes the token. It tries every step
    even when one fails, reports the failures together, and succeeds again
    on a sandbox that is already gone.
  - `reap_orphans` removes containers and networks that no live sandbox
    owns (after a crash). It only lists those labelled with this Bridge's
    instance, a digest of its database path, so two Bridges on one engine
    never remove each other's live sandboxes.
  - The egress proxy listens on loopback when the engine runs in a VM
    (Docker Desktop, a Podman machine) and on the default bridge's gateway
    for Docker on Linux. Rootless Podman on Linux is reported as
    unsupported for now.
- `LocalWorktreeSandboxProvider`: a detached `git worktree` under Bridge's
  data directory. Commands run with a cleared environment (`PATH`, `HOME` set
  to the sandbox, `LANG`, `GIT_TERMINAL_PROMPT=0`). Preflight reports that
  egress is not enforced. Teardown removes the worktree.
- Exec and collected artifacts are scrubbed: every known secret value for
  the sandbox (its pass, any token) is replaced, then
  `secret_interception::sanitize` runs over text. Binary artifacts have known
  values masked byte for byte. An artifact path must be relative, inside the
  workspace, and not reach through `..` or a symlink. Size limits: 50 MiB a
  file, 200 MiB a call.
- `exec` takes an argv (never a shell string), an env map whose names must be
  `[A-Z_][A-Z0-9_]*` and not proxy or git-credential variables, and a
  timeout. A timed-out exec reports `timed_out` and the caller tears down.

### Preflight RPC

- `factory/sandbox_preflight` (protocol 1.86) returns each provider's status:
  - whether it is available, and the engine name and version;
  - whether the engine is rootless or isolated in a VM;
  - named checks, each passed or failed with a detail;
  - the egress proxy's listening state;
  - whether a GitHub App is configured;
  - snapshot cache counts;
  - live sandboxes.
- With a `runId`, it also returns the admission verdict for each provider
  under that run's scope, tier and policy. It never writes an audit event:
  a preflight is a question, not an attempt.
- The first preflight that finds an engine starts the egress proxy. Asking
  for `localWorktree` alone never touches the engine.
- Errors use the P1 wire contract: code `invalid` (1000) with `data.reason`.

## Unit Tests

- `egress_tests.rs`:
  - host rule parsing (valid, wildcard, port, refused shapes);
  - wildcard matching (apex not matched);
  - every always-refused range, including embedded IPv4 forms;
  - private ranges refused by default and allowed by an org CIDR;
  - metadata refused even under an org CIDR of `169.254.0.0/16`;
  - a mixed resolution is refused;
  - IP-literal destinations.
- `policy_merge_tests.rs`:
  - grant tri-state (undecided, granted, refused, loosening);
  - CIDR introduction by org only;
  - subset narrowing;
  - invalid and public CIDRs refused;
  - the P1 policy hash is unchanged.
- `admission_tests.rs`:
  - each refusal code, with its audit event and chain;
  - admitted tasks write nothing;
  - a solo L0 opt-in to local worktree is admitted;
  - org grants by a team layer do not count.
- `git_tokens_tests.rs`:
  - branch name rules;
  - JWT shape, claims and signature, verified with the public key of a key
    generated by `openssl` at test time;
  - mint and revoke requests against a local fake API;
  - PKCS#1 and PKCS#8 loading;
  - Debug redaction.
- `git_gateway_tests.rs`:
  - pkt-line parsing (flush, delim, oversize, short, non-hex, truncated);
  - ref checks (only branch, other branch, `main`, delete, tags, mixed
    list);
  - route parsing (allowed paths, other repo, traversal, query variants).
- `sandbox_tests.rs` (fake CLI):
  - container argv invariants (no mounts, caps dropped, uid, internal
    network, proxy env);
  - snapshot hit and miss, rebuild on lockfile or recipe change;
  - LRU eviction skipping in-use images;
  - unpinned base image refused;
  - teardown order, idempotence and aggregated failures;
  - orphan reaping;
  - exec env validation;
  - artifact path validation and size limits;
  - scrubbing of stdout, stderr and artifacts.

## Integration / Functional Tests

- `egress_proxy_tests.rs` (real loopback sockets, fake resolver and dialer):
  - `CONNECT` to a declared host tunnels bytes to an echo server;
  - an undeclared host, `169.254.169.254`, `10.0.0.5`, `::ffff:10.0.0.5` and
    a declared host resolving to `10.0.0.5` (rebinding) all get 403 with the
    right code and a recorded denial;
  - missing or wrong credentials get 407 or 401;
  - plain HTTP is refused;
  - an oversized head gets 431;
  - unregistering refuses the next request.
- Gateway through the proxy (fake upstream on loopback):
  - a fetch is forwarded with the token injected and the client's
    `Authorization` replaced;
  - a push to the task branch is forwarded with the full body intact;
  - a push to `main`, a delete, or another repository never reaches the
    upstream.
- Local worktree provider against a real temporary git repository:
  - prepare, then exec with a cleared environment (a parent secret env var
    is absent);
  - collect artifacts with a symlink escape refused;
  - teardown removes the worktree.
- Docker integration, `#[ignore]`, run with
  `BRIDGE_FACTORY_DOCKER_TESTS=1 cargo test -- --ignored factory_docker`,
  needs a running Docker:
  - snapshot build, then hit, then rebuild after a lockfile change;
  - inside the task container, `curl` (or a TCP connect) to an undeclared
    host, `169.254.169.254` and `10.0.0.1` fails, and through the proxy an
    undeclared host gets 403;
  - environment, stdout and artifacts never contain the pass;
  - after teardown no labelled container or network remains, also after a
    timed-out exec.

## Smoke Tests

- `cargo test -p bridge-core factory::` passes.
- `cargo test -p bridge-protocol` passes, including handshake additivity over
  1.85 and the generated artifact drift tests.
- `cargo test -p bridged dispatch` passes.
- `bun run lint` and `node scripts/clippy-ratchet.mjs` pass.

## E2E Tests

N/A. There is no UI in P2. The DAG runner that calls `prepare` per task is
P3 (#1361). The Docker integration tests above are the end-to-end path for
a sandbox.

## Manual / cURL Tests

With `bridged` running and Docker started:

```sh
bridge-rpc factory/sandbox_preflight '{}'
# providers[kind=container].available = true, checks all ok, proxy listening
```

Without Docker running, the container provider is reported unavailable with
an `engine_reachable` check that failed and a detail, not an error.

## Fuzzing and mutation testing

- Fuzz (untrusted input from the sandbox):
  - `factory_egress`: the decision for arbitrary hosts and addresses; a
    refused range is never allowed;
  - `factory_git_push`: pkt-line and ref-update parsing never panics, and an
    accepted list only names the task branch.
- Mutation-test `egress.rs`, `git_gateway.rs`'s ref check and `admission.rs`,
  scoped to those files.

# Plug-and-play providers and auto selection

Added after P2 so Factory auto mode runs on a Mac with no Docker. Everything
above still holds: the container provider, the egress proxy and the git
gateway are unchanged, and the stack built on them keeps working.

## Design decisions locked before code

- Three providers join `container` and `localWorktree`:
  - `sandboxRuntime`: `@anthropic-ai/sandbox-runtime` (srt), Seatbelt on
    macOS and bubblewrap on Linux, around a private `git clone --shared`.
  - `e2b`: an E2B microVM, seeded and drained with git bundles.
  - `harnessNative`: a private clone on the host for a harness that
    sandboxes itself. Bridge enforces nothing, so it gets the local
    worktree's admission rule: L0 and L1 only, an org grant under an org.
- Auto mode picks the first provider that is available and admitted, in
  the order `container`, `e2b`, `sandboxRuntime`, `harnessNative`,
  `localWorktree`. "Available" for srt means a real command ran through it.
- `BRIDGE_FACTORY_SANDBOX_PROVIDER` pins one provider. A pin that cannot
  run, or a misspelled one, is refused with the reason; it is never
  swapped for another provider.
- With nothing usable at L2 and above, auto mode refuses and says how to
  get a sandbox (install srt, start Docker, or set an E2B key).
- No GitHub token enters srt, E2B or harness-native sandboxes. Their task
  branch comes back with `export_branch`: the host fetches only
  `refs/heads/<task branch>` from the clone or bundle, with
  `fetch.fsckObjects` on and hooks off. The container keeps pushing through
  the git gateway.
- srt guardrail mode cannot be written as srt settings (its allow list
  refuses `*` and `*.localhost`), so commands run through `srt_run.mjs`,
  which drives srt as a library: names no rule decided are allowed, and IP
  literals are classified there, since srt checks resolved addresses for
  names only.
- E2B is configured only by `BRIDGE_FACTORY_E2B_API_KEY`; a bare
  `E2B_API_KEY` exported for other tools never routes runs to a cloud VM.

## Functional behavior

### srt (`factory/sandbox_srt.rs`, `factory/srt_run.mjs`)

- Settings validate under srt's schema; `prepare` checks them and fails
  with `invalid_sandbox_settings`, leaving nothing behind, if srt would not.
- Credential denies are absolute paths under the person's real home
  (`.ssh`, `.aws`, `.config/gh`, `.codex`, `.claude`, shell history,
  keychains, browsers, ...) plus Bridge's data directory.
- Writes: the clone, the task home and `/tmp`; never the clone's
  `.git/config` or `.git/hooks`.
- Network: loopback, private, link-local, CGNAT and metadata destinations
  are refused, by name and by literal (decimal, hex, IPv6-mapped); public
  destinations pass in guardrail mode; only policy hosts in allowlist mode.
- The wrapper keeps `TMPDIR=/tmp` (srt's socket paths must fit macOS's
  104-byte limit); the sandboxed command gets the task's own tmp.
- Exit status is the command's; 125 means the sandbox itself failed.

### E2B (`factory/sandbox_e2b.rs`)

- The base commit goes in as a bundle through a temporary hidden ref that
  is deleted after. The VM inits a repo and fetches that ref (a plain clone
  of a bundle whose only ref is outside `refs/heads` copies nothing).
- A seed failure deletes the VM. A refused task never creates one.
- `export_branch` bundles `refs/heads/<branch> ^base` in the VM; a branch
  with no new commits returns `commits: 0` and writes no ref.
- An `end` event with no `exitCode` is exit 0 (proto3 JSON omits zero); an
  `end.error` is not success.
- Egress: guardrail opens the internet and denies private ranges;
  allowlist opens its hosts and denies `0.0.0.0/0`; an empty allowlist
  turns internet access off.

### Preflight RPC

- A full preflight adds `recommended?` and `recommendedReason?`; a narrowed
  one (with `provider`) adds neither.

## Tests

- `sandbox_srt_tests.rs`: settings srt accepts (a fake runner applies srt's
  pattern rules), absolute credential denies, write rules, preflight with
  srt missing and working, a settings refusal cleans up, commit in the
  clone and export of only the task branch, a deleted branch is an error, a
  token is refused, `package_of` finds the package behind an `srt` link.
- `live_srt_holds_the_boundaries_and_returns_the_branch` (ignored, run with
  `BRIDGE_FACTORY_LIVE_SRT=1 -- --ignored`): real srt refuses the key, the
  data directory, an outside write, a hook, a git config change and three
  routes to a loopback listener, then exports one commit.
- `sandbox_e2b_tests.rs`: a fake VM that runs the real git commands proves
  the bundle round trip, seed-failure cleanup, scrubbing, the network
  mapping, `from_env` ignoring `E2B_API_KEY`, and the decoder cases.
- `sandbox_service_tests.rs`: auto selection order, refusals with how-to,
  pins refused not swapped, `select_for_auto` agrees with preflight.
- `admission_tests.rs`: srt and E2B at every tier; harness-native exactly
  like a local worktree.
- Live end to end, by hand: auto selection picks srt on a Mac without
  Docker, an agent fixes a bug and commits inside it, and the branch lands
  in the source repository.
