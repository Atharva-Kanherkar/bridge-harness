# Managed agent runtimes

Bridge can install and remove the runtimes behind Claude, Codex, and OpenCode without owning the copies a user installed themselves. The integration code stays part of Bridge; the vendor runtime is the separately managed payload. Installation and authentication remain independent: Bridge never collects, proxies, migrates, or deletes a vendor credential.

The whole design turns on one question — *can Bridge prove it owns these bytes?* — and it is answered by a receipt, never inferred. Every layer re-asks it rather than trusting the layer below.

## Bridge is not a distributor

Payload bytes always come from the vendor's own source. What Bridge ships is the pinned version, the expected integrity, and the resolution logic. All three runtimes install as npm dependency closures, because npm is the official distribution channel for `@anthropic-ai/claude-agent-sdk`, `@openai/codex`, and `opencode-ai`, each publishes the same version there as on its releases page, and each ships its platform binary inside a platform-specific package.

Closures are pinned by lockfiles committed under `runtimes/`, so `npm ci` verifies every tarball against a recorded SRI hash, and installed with `--ignore-scripts`: the binary is already in the platform package, so no vendor postinstall needs to run and none does.

An npm tree is not byte-reproducible across machines — all three pull platform-specific binaries — so there is no honest constant to pin the installed tree against. The supply-chain guarantee is npm's per-tarball integrity from the lockfile; the tree digest described below is computed from the result and does a different job: proving ownership and catching later drift. The release-artifact source kind (a single published file with a publisher-pinned SHA-256) remains supported and tested for a future non-npm runtime.

npm creates `node_modules/.bin` shims as symlinks, and the payload engine rejects any tree containing a symlink, so those shim directories are pruned before the payload is digested. Bridge launches a platform binary by path and never resolves through `.bin`.

## Receipts and the integrity digest

An installation lives at a deterministic path derived from agent, version, platform, and integrity, and carries an embedded receipt plus an atomically written active receipt. Install copies into a sibling staging directory, verifies the digest of what was actually *stored* rather than what was promised, marks the entrypoint executable, then renames the complete installation into place. A crash before promotion leaves no active installation; a crash after promotion but before the active receipt leaves an embedded receipt that a retry of the identical recipe verifies and adopts without recopying.

The digest describes the logical tree that lands under `payload/`: entries sorted by canonical relative path, folded in as `dir\0<path>\0` or `file\0<path>\0<len><bytes>`. Three properties are deliberate. Paths are joined with `/` and must be valid UTF-8, so a tree digests identically on every host and two distinct non-UTF-8 names cannot collide. Directories are hashed, so an added or removed empty directory is drift rather than an invisible change. File bytes stream through the hasher, so memory stays flat regardless of payload size — a real runtime tree is a quarter of a gigabyte.

Permission bits are not hashed: they do not survive every transport, and hashing them would make a digest platform-specific. The one bit that matters is enforced instead — install marks the entrypoint executable, and status reports `EntrypointNotExecutable` when that stops being true, because an installation that can only fail with EACCES at spawn time is not ready.

Provenance is not identity. The receipt's `source` records where the installed bytes came from; `integrity_sha256` pins which bytes they are, and the installation id derives from agent, version, platform, and integrity without `source`. Comparing provenance in the ownership gate meant a relabelled but byte-identical artifact mapped onto the same directory and then failed its own check, wedging install and repair while status still reported healthy.

Uninstall reads and validates the receipt chain, requires every owned path to be a safe relative descendant of the managed root, and removes only that receipt-owned installation plus the active receipt. A corrupt or mismatched receipt, an unproven directory, a symlinked managed ancestor, or an owned path outside the exact installation all fail closed without deleting anything. Superseded installations are reclaimed on install and uninstall when their own receipt proves Bridge wrote them; a directory with no such proof is never pruned.

## Resolution order

Every agent resolves the runtime it will launch in one order: the executable the user configured explicitly, then a Bridge-managed receipt-bound payload, then a copy bundled with the app, then the system PATH. The first hit wins.

A runtime found on PATH resolves as external. It stays usable, it is reported so a user can see the copy they already have, and it is never Bridge's to remove. An explicit user configuration outranks even a managed payload, because overriding it would be Bridge deciding it knows better. A managed payload that has drifted is not handed out at all — resolution falls back rather than launching bytes that no longer match their receipt, so a tampered managed install degrades to the user's own copy instead of breaking the agent. A launch checks the receipts and the entrypoint every time, but it does not wait for a walk of the whole tree: once this process has verified a tree, a launch trusts it, and a walk older than 30 seconds is repeated in the background. Drift in a file beside the entrypoint is therefore refused from the launch after that walk. The status and repair screens walk the tree on every read.

Managed payloads live under the leased data directory, registered by `BridgeCore::boot` rather than by each host so a future host cannot forget. Until a root is registered the managed tier is inert and the agents behave exactly as they did before managed payloads existed.

## Keeping agents current

A new provider model reaches a person only when the agent binary that talks to it updates, and the pins above move only with a Bridge release. So `agent_updates` keeps every agent the person uses at the newest vendor release on its own, and nobody presses Update.

```mermaid
flowchart LR
  T[every 6 h, and 90 s after start] --> U{agent in use?}
  U -- no --> S[skip]
  U -- yes --> L[npm latest, inside the agent's version window]
  L --> N{newer than the copy that runs?}
  N -- no --> S
  N -- yes --> B{a session is running on it?}
  B -- yes --> R[retry in 10 min]
  B -- no --> I[install to staging]
  I --> V{the staged binary runs and reports the release}
  V -- no --> K[keep the current copy, back off this release for a day]
  V -- yes --> P[promote, refresh models]
```

- **What it follows.** The vendor's npm `latest` for `@anthropic-ai/claude-agent-sdk`, `@openai/codex` and `opencode-ai`, inside a window per agent: the SDK's pinned minor (`0.3.x`, where the API the sidecar calls may change), Codex's major, OpenCode's major. A prerelease is never followed. The compiled pin is the floor: a first install is never older, and an unreachable registry leaves everything as it is. Cursor ships a release artifact with no channel Bridge can verify, so it stays on its pin.
- **In use.** The person has a chat on the agent, or Bridge already keeps a copy of it. An agent the person configured an executable for is never touched. A person's own copy that is current keeps running; when it falls behind, Bridge installs its own, which then outranks the PATH copy as above, and leaves the person's copy where it is.
- **The closure.** A release other than the pin gets a lockfile from `npm install --package-lock-only`, seeded with the committed lockfile so every dependency the new release still accepts keeps its reviewed version (for Claude 0.3.334 over 0.3.322, none of the 108 third-party packages changed). Before anything installs, every package must pin a SHA-512 from `registry.npmjs.org`, the root must be exactly the release asked for, and the Codex and OpenCode closures may hold only the vendor's own packages. Then it installs through the same `npm ci --ignore-scripts`, digest and receipt path as a pin.
- **The check.** The staged entrypoint has to answer `--version` (with the release just installed, for Codex and OpenCode), Codex also has to answer the `app-server` `initialize` handshake, and Claude's SDK module has to load in Node and export `query`, before the copy may replace one that works. A failed release backs off for a day; a newer release is tried at once.
- **Running sessions.** An agent with a live session is not replaced; the keeper looks again in ten minutes.
- **After.** The adapter re-reads its availability and models, and `adapters_changed` tells clients, so a new model appears in the picker without a restart.
- **Status.** `pinnedVersion` names the release Bridge keeps the agent at (the pin until the keeper has looked), `updateAvailable` is true only for a Bridge copy behind it (never for a newer one, which once offered a downgrade), and `updating` is true while the keeper installs.
- **Off switch.** `BRIDGE_AGENT_UPDATES=off` starts no keeper, for development and CI.

The live proof is `cargo test -p bridge-core --test managed_agents_live keeper_ -- --ignored --nocapture`: it moves Codex from its pin to npm's latest and installs the newest Claude SDK in its minor, from the real registry.

## Lifecycle states

Ten states — `not_installed`, `installing`, `installed`, `ready`, `running`, `stopping`, `uninstalling`, `external`, `broken`, `repairable` — with a closed transition relation. Payload ownership, integration readiness, and process liveness are three independent facts and are never collapsed into one boolean.

Two absences from the transition matrix are load-bearing rather than oversights. `running` has no edge to `uninstalling`, so a payload cannot be removed underneath a live process and a fresh launch cannot be handed a path being deleted; the only route is `running → stopping → uninstalling`. And no state Bridge does not own the payload in — `external` included — can begin uninstalling at all.

Only the in-flight states are stored. Every other state is derived from a fresh observation, because storing the last state and converging along legal edges would force the machine to lie: a payload that vanished out of band would have to be reported as having passed through `uninstalling`, which says Bridge removed it.

Crash loops are bounded. Consecutive launch or run failures count against a budget that saturates, so a long-lived agent cannot wrap the counter back into a state where Bridge would resume relaunching it. An agent whose budget is spent reports `broken` rather than `ready` — reporting readiness for something Bridge will refuse to start invites a caller to keep asking — while remaining reinstallable and removable. Retained failure context is redacted through `secret_interception::sanitize` and length-bounded, because the most useful context available is a provider's stderr tail, which is also the likeliest place for a token to appear.

## The agents RPC domain

`agents/list_managed_agents`, `inspect_managed_agent`, `install_managed_agent`, `repair_managed_agent`, and `uninstall_managed_agent`. Deliberately separate from the `marketplace` domain, which is about plugins running *inside* an agent: different lifecycle, different ownership, different failure modes.

Operations run to completion and their result says what happened — installed, repaired, removed, already current, already absent — plus the post-operation status, so a client needs no second round trip. There is deliberately no operation id and no progress stream: handing back a correlation id for a stream that will never reference it invites a client to wait forever. Backgrounding these is a future change with a new result shape, not a reinterpretation of this one.

Eight conditions get stable codes in a `3000` range: unsupported platform, integrity failure, external-not-managed, busy, corrupt receipt, vendor prerequisite missing, uninstall not permitted, and unknown agent. They live in a typed domain error mapped at the dispatch boundary rather than widening `BridgeError`, whose `1000` codes mirror its own variants; an underlying I/O or database failure keeps its own code instead of being flattened into a managed-agent condition. Both host modes deliver the same `{code, kind, message}` envelope, because a code dropped in one mode pushes clients straight back to matching message text.

Removal additionally refuses while a provider process is alive for that agent, checked against tracked adapter pids and their recorded OS identity. A stale row must not make an agent permanently un-removable, so identity is verified rather than assumed.

## The desktop surface

Settings → Coding agents. One row per integration shows its installation source and version. Open the row for installation, sign-in, and defaults for new chats. The [settings and onboarding guide](settings-and-onboarding.md) explains the first-run flow and the difference between coding agents, apps, skills, and Bridge's internal roles.

Removal is offered if and only if `status.removable` is true: the API's own answer to "is this Bridge's to remove". The UI never derives removability from a state string, so a future state it has never heard of cannot open the destructive path. A working user install reads as settled: it says it works, names itself as the person's own copy, and says what Bridge does about updates, with nothing to press. There is no Update button anywhere: Bridge applies updates itself (see Keeping agents current), and a row shows Updating, with the release it moves to, while it does.

Removing asks first, and the confirmation names the exact payload — label, version, path — and states what survives: conversation history, vendor configuration, sign-in, and any copy the user installed themselves. Focus lands on the keep action, which is also first in tab order, because a dialog that autofocuses its destructive action turns a stray Enter into an uninstall.

## Authentication boundary

The installation lifecycle owns no credential, and no field in the agents wire surface concerns authentication. The desktop reads authentication separately from adapter health and can open supported vendor CLI sign-in flows. It waits for fresh health results after login closes; a closed pane is not proof of sign-in. A vendor that needs a login surfaces its own message under the vendor-prerequisite code. Installation and account readiness remain separate facts.

## What is deliberately not done yet

Install and repair are synchronous. Measured against the live registries they take 15–32 seconds per agent, which is tolerable but blocks the caller; a background job runner with a real operation id and a progress stream is the follow-on, and the notification contract for it already exists.

`processId`, `consecutiveFailures`, `lastFailure`, and `vendorMessage` are declared on the status payload but not yet populated: they need the lifecycle coordinator wired with a readiness probe and a process supervisor, which is where those facts live. The UI renders them already.

Status recomputes the payload digest on every call with no mtime or size fast path. For claude's 5552-file tree that is measurable, and a cache needs an invalidation design rather than a quick fix.

The module's symlink defenses are check-then-use rather than capability-based, and `sync_directory` is a no-op off Unix, so the durability half of atomic promotion is weaker on Windows. Both are recorded rather than implied to be stronger than they are; migrating onto `cap-std`, already used by `workspace_files`, is a scoped follow-up.

## Agents from the ACP Registry

Beyond the built-ins, any agent in the [ACP Registry](https://agentclientprotocol.com/get-started/registry) can be added from **Settings, Coding agents, More agents**, the way T3 Code serves them. One generic harness (`registry_acp_adapter`) runs every one of them over the shared ACP runtime (`acp_harness`, which Grok Build also uses), so adding an agent is data, never code.

```mermaid
flowchart LR
  R[registry.json + logos<br/>cdn.agentclientprotocol.com] -->|ETag refresh| C[acp_registry cache]
  C --> U[More agents panel]
  U -->|agents/install_acp_agent| I[acp_registry_install]
  I --> P[receipt.json<br/>data/acp-agents/id]
  P -->|boot, or live on install| A[AdapterRegistry]
  A --> H[RegistryAcpAdapter over AcpSession]
```

- **Install sources are the registry's own.** A binary comes from its entry's HTTPS archive, checked against the published SHA-256 when there is one. An `npx` package is installed with the user's `npm` into `data/acp-agents/<id>/<version>-npx`. A `uvx` package is installed with the user's `uv`, with `UV_TOOL_DIR` and `UV_TOOL_BIN_DIR` pointing there. The preference order is binary, then npx, then uvx. Nothing is mirrored or modified, so what runs is the vendor's unmodified artifact. That is also the line vendor terms draw (Antigravity allows its unmodified harness behind a third-party UI over ACP).
- **Archives are untrusted.** The format is read from the download's bytes, not its URL. Extraction never writes through a symlink (every ancestor must be a real directory, and a file is created exclusively without following links), refuses absolute paths, `..` and links that climb out, and checks every link after extraction. It is capped at 4 GiB and 200,000 entries, and keeps permission bits only. Downloads are capped at 1 GiB. The declared command must resolve inside the root.
- **Package specs are checked.** An npm spec must be a plain or scoped name at an exact version, and a uv spec a PEP 508 name at a literal version. Both are passed after `--`, so a flag, URL or path in a catalog entry never reaches a package manager.
- **The receipt decides.** An agent is installed when its receipt names a version directory, and an executable inside it, within the agent's own directory. Every install attempt goes to a fresh directory and the receipt is written last, so a failed update or reinstall leaves the previous version and its receipt untouched. The version an update replaces is kept for sessions still using it, and older ones are pruned.
- **No duplicates.** Registry ids Bridge already runs natively (`claude-acp`, `codex-acp`, `cursor`, `opencode`, `opencode-v2`, `grok-build`, `pi-acp`) are shown as built in and cannot be installed as a second harness, and a registry install can never take a built-in's id.
- **Sign-in is the agent's.** An `agent` method runs through ACP `authenticate`, and the agent opens the browser. A `terminal` method, or one carrying `_meta["terminal-auth"]`, runs in the provider-login terminal (`start_provider_login` takes a `method` to pick one), and a session check proves the result when it ends. An `env_var` method is named so the person can set it. Bridge never reads what the agent stores.
- **Nothing blocks, one operation per agent.** Refresh, install and sign-in return at once and finish on their own threads, with progress on the catalog snapshot (`refreshing`, `operation`); clients re-read it on `adapters_changed`. Install, update, sign-in and removal claim the agent first, so they never overlap, and a panic releases the claim. Reading the catalog reads the cache, and only an explicit refresh or an install reaches the network.
- **Logos.** The daemon fetches each agent's SVG only from the registry CDN, capped at 128 KiB, and sends it as a `data:` URL. The client draws it as an image, never as inline markup: tinted to the mark's ink when it is one colour, as published when it carries its own colours. Only `https:` source links reach the client.

Bridge keeps an added agent at the version the registry lists, in the background, the same way it keeps the built-in agents current; the person adds and removes agents and never updates one.

Not done yet: an entry form for `env_var` keys, custom local ACP commands, native session import, and `linux-*-musl` targets.

## Verification

The per-behaviour tests run offline against fixtures. Because fixtures always have the shape their author imagined, a separate opt-in test drives the real thing:

```
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core \
  --test managed_agents_live -- --ignored --nocapture --test-threads=1
```

It installs each agent from its vendor registry, asserts the receipt's entrypoint is a real executable at the platform-package path, asserts no symlink survived into an owned payload, checks the digest is stable across reads, confirms a repeat install converges instead of redoing the work, uninstalls, confirms a user-owned runtime is byte-identical afterwards, and reinstalls. A second test proves removal is refused with the busy code while a live pid is recorded for the agent, against a real installed tree.

Measured on macOS arm64: claude 254 MB across 5552 files in 31.9s, codex 262 MB across 14 files in 28.3s, opencode 136 MB across 10 files in 14.8s. Two very different tree shapes exercising the same digest and pruning path is stronger evidence than either alone.

`scripts/check-builtin-adapters.sh` remains the gate that the three integrations' capabilities, sandbox modes, and normalization did not drift while any of this landed.

## Codex prompt prefix

Whether `developerInstructions` sits at the head of Codex's cacheable prefix, and whether the `instructions` field Bridge also sent on `thread/start` did anything, was recorded as unverified. It was measured against codex-cli 0.159.3 through `codex app-server`, with ephemeral threads carrying about 16k tokens of unique developer text (a fresh nonce per run) and a read of `thread/tokenUsage/updated` `last.cachedInputTokens` after each turn.

| Setup | Turn 1 input / cached | Turn 2 input / cached |
| --- | --- | --- |
| `developerInstructions` only, thread 1 | 29255 / 13312 | 29271 / 29056 |
| `developerInstructions` only, thread 2, identical text | 29255 / 13312 | 29271 / 29056 |
| `developerInstructions` + `instructions`, thread 1 | 29258 / 13312 | 29274 / 29056 |
| `developerInstructions` + `instructions`, thread 2, identical text | 29258 / 13312 | 29274 / 29056 |

- **`instructions` is dead weight.** `ThreadStartParams` declares `baseInstructions` and `developerInstructions` but no `instructions`. A thread started with only `instructions` answered `NONE` to a question about a code word in it, while `developerInstructions` and `baseInstructions` were both honored. Token counts and cache hits are the same with or without the field, so Bridge no longer sends it.
- **The developer text follows the base prompt.** Every thread, whatever its developer text, reuses the same 13312 cached tokens on turn 1, so a base prefix independent of that text comes first. Within a thread the whole prompt is cached from turn 2 on (about 99%).
- **Cross-thread reuse of the developer text itself was not observed.** A second thread with identical text re-read only the 13312-token base on turn 1. Bridge keeps one thread per session, so this does not change its cache behaviour.

`prompt_authority` therefore marks Codex `appendable: Supported`. `readable` and `replaceable` stay refused: `developerInstructions` layers rather than replaces, and the base could only be replaced through `baseInstructions`, which Bridge does not send.
