# Send latency

A send crosses four hops. One measurement answers one question about the send.

| Hop | Boundary | What it includes |
| --- | --- | --- |
| 1 | Click to Bridge accepting the send | Composer work, RPCs, chat creation, preparation, and input delivery. |
| x | Bridge launching the harness through readiness | Bridge’s launch, prompt and context preparation, adapter startup, and the harness boot it waits for. Warm sends reuse the adapter. |
| y | Harness request to the first model output | Harness and provider execution, including model effort and queueing. |
| 2 | Output arriving at Bridge through paint | Frame normalization, forest persistence, publication, client delivery, and webview rendering. |

## Budgets

The release-mode benchmark drives the real core API and forest writer with an in-process adapter, a Git workspace, 1,500 visible chats, 50,000 Bridge-owned background runs, and 300,000 forest entries. Each round takes 60 samples after five warm-ups. The check has no model or RPC network dependency.

| Metric | Timed operation | p95 target | Measured p95 |
| --- | --- | ---: | ---: |
| New chat | Configured create, prepare, start, and submit | 300 ms | 175.33 ms |
| Warm send | Prepare and submit on the idle, already-launched chat | 50 ms | 1.07 ms |
| Forest entry | Handle one warm streaming frame and commit one forest entry in the Git workspace | 5 ms | 0.98 ms |
| App state | Build the app state and encode its JSON response | 150 ms | 78.32 ms |

The measured column records the median of three release-mode rounds on THINKBOOK (Linux x86-64, 2026-11-25), on `35cf95b6` with the benchmark and fixture version 1.

The Send latency job publishes the current p95 beside each target in the job summary. It compares the fastest of three round p95s for the merge base and head on one runner: a loaded runner stalls whole rounds now and then (new_chat's p95 on one commit read about 13 ms in some rounds and 32 ms in others), stalls only add time, and a real slowdown moves every round. A metric fails when its slowdown exceeds the larger of 20% of the base p95 or the noise floor. The floors are 1 ms for forest persistence, 10 ms for new_chat (above the spread between fastest rounds of one commit), and 5 ms for the other metrics. The summary flags absolute target overruns, including ones already present on the merge base. Download the `send-latency` artifact for both sets of raw reports and the compared revisions.

CI shares the workload and keeps each revision's composer entry points. A change to how the composer creates or starts a chat should update the corresponding calls in [`composer.rs`](../src-tauri/bridge-core/src/live_turn/tests/send_latency/composer.rs).

Run one round from the repository root. On THINKBOOK, prefix the command with `/home/ayushparihar/.local/bin/agent-run` when outside `ai.slice`.

```bash
cargo test --release --locked --manifest-path src-tauri/Cargo.toml -p bridge-core --lib \
  live_turn::tests::send_latency::measure -- --exact --ignored --nocapture --test-threads=1
```

## Latency ledger

The latency rows in the `events` table carry durations, counters, and bounded names. The report groups samples by harness and gives percentiles in seconds. A step can include a one-off wait, so check its sample count as well as its p95.

| Row | Producer and fields |
| --- | --- |
| `latency.client` | Webview milestones from the click to each RPC, the first frame, the first output published by the core, received, and painted. Steps are offsets from the click. |
| `latency.rpc` | One daemon send-path RPC, broken down into dispatch, serialization, and write time, with response bytes. |
| `latency.rpc_window` | Per-minute counts, mean and maximum latency, and largest payload for state reads and slow requests. A window mean describes a batch of calls. |
| `latency.create_chat` | Configured chat creation's state-build and wire-conversion steps, with the snapshot session count. |
| `latency.launch` | Chat start's resolve, prompt, context, spawn, and persistence timings. |
| `latency.submit` | Input submission's gates, resume when needed, routing, preparation, and the parts of delivery: `repo_stamp`, `team_rules`, `provider_write` (the harness has the message here), and `persist`. |
| `latency.harness` | Claude sidecar milestones from input on stdin through init, requesting, first byte, and first token. |
| `latency.turn` | One row per turn of every harness: from the input handed to the provider to the first frame, first output, first text, and end. `firstOutputBridgeMs` is the time Bridge itself held the first output, from reading it to publishing it. |
| `latency.db_lock` | Per-minute hold time of the database writer lock: the top call sites (`file:line`) by total hold, with calls, p99 and maximum. Holds of 50 ms or more are also logged to stderr. |

Read a live Bridge data directory with a Node version that provides `node:sqlite`, such as Node 22. The report opens the databases read-only. Its `bridge.persist_gap_same_frame` is a historical estimate from the gap between persisted entries belonging to one provider frame. Use it alongside the direct fixture measurement.

```bash
node scripts/latency-report.mjs --data-dir /path/to/bridge-data --since 2026-11-01
```

Use a running daemon in an isolated data directory for the socket experiment. The `state` mode reads the all-sessions compatibility method, `state/get_state`. The desktop benchmark above uses the app's `state/get_app_state` endpoint. The `chat` experiment runs real cold and warm turns and can incur provider charges.

```bash
node scripts/latency-experiment.mjs state --data-dir /path/to/scratch-bridge --n 5
node scripts/latency-experiment.mjs chat --data-dir /path/to/scratch-bridge --harness claude --n 3
```

On MACBOOK, get the PID of the running `bridged` process and sample it while reproducing a slow send.

```bash
sample <bridged-pid> 10 -file /tmp/bridge-latency-sample.txt
```

Find the dispatch and adapter reader threads. Look for time waiting on the database mutex, time inside SQLite queries or response encoding, and time waiting on child processes. Match the profile to the send, launch, and RPC rows from the same window.

## Performance rules

- Keep work in the send and per-frame paths bounded independently of session and history counts. Build app-wide state on the state-read path. The composer uses `sessions/create_configured_chat_session` and `sessions/start_chat_session`; legacy `sessions/create_configured_chat` and `sessions/start_chat` still return full state for older clients.
- Keep process creation, network calls, and filesystem scans outside the database guard. The streaming repository-stamp tests cover the warm path. The remaining stamp fallback and general assertion are tracked in [#1042](https://github.com/Atharva-Kanherkar/bridge-harness/issues/1042) and [#1043](https://github.com/Atharva-Kanherkar/bridge-harness/issues/1043).
- Build an adapter's descriptor before taking the database, and only the one the caller needs. Building all of them reads every installed runtime and, on macOS, the Keychain.
- Release cache locks before filling them. Refresh once per key and serve the most recent known value while refreshing.
- Prefer read connections for reads independent of the writer’s uncommitted state. Keep forest persistence and publication in order.
- Measure the same workload before and after a performance change. Include the synthetic comparison and use the live ledger to explain which hop changed.

### Read pool kill switch

Reads that do not depend on the writer's uncommitted state run on a small pool of read-only connections (`bridge_core::read_pool`, through `BridgeCore::with_read`). Set `BRIDGE_READ_POOL=off` (or `0`, `false`, `disabled`) before Bridge starts to turn the pool off: every such read then takes the writer lock again, exactly as before the pool existed. The value is read once at boot. Use it only to rule the pool out while investigating a wrong or stale read; it brings back the lock waits the pool removed.

### Prewarm kill switch

While a person types the first message of a new Claude, Codex or OpenCode chat, the app asks the core (`sessions/prewarm_chat`) to start the agent for that draft under a reserved chat id, so its boot is over by Send. Claude starts whole. Codex and OpenCode write to their own settings or history when a conversation opens, so only their process starts and the first send opens the conversation in it. An OpenCode 1.x server also loads its providers, folder services and MCP servers ahead of the first prompt, on every chat start. The first send adopts the warm process only when the launch it would make has exactly the warm launch's fingerprint; any difference stops the warm process and launches cold. One warm process exists at a time; it stops after 3 minutes with no touch, when its draft closes, when its daemon connection closes, on a settings or account change of its agent, on sign-out and at shutdown. Each first launch's `latency.launch` row carries a `prewarm` object (`outcome` of `adopted`, `mismatch`, `dead` or `gone`, `ageMs`, `droppedFrames`, and the differing component names of a mismatch). Set `BRIDGE_PREWARM=off` (or `0`, `false`, `disabled`) before Bridge starts to turn it off: the method answers `skipped: disabled`, a reserved id on create is ignored, and every first Send launches cold as before. The value is read once at boot. The design is in [`testing/perf-prewarm-claude-launch.md`](../testing/perf-prewarm-claude-launch.md).

A chat that already exists gets its agent back before the message too (`sessions/warm_chat`): on the first keystroke, and one second after a chat used in the last 24 hours comes on screen. The message may never come, so this start leaves the chat's place in the lists and its history as they were, and a thread that does not load is left to the send. A chat that has ended (stopped, cut off, or running when Bridge quit) waits for the keystroke, because a start reopens it: that clears the notice of a cut-off turn, and an open chat keeps its project from switching branches. One such agent with no turn yet is kept, for 5 minutes, beside the idle agents that had one, and never replaces them. `BRIDGE_PREWARM=off` turns this off as well.

## Build profiles and daily driver

Development builds (`bun run tauri dev` and `bun run dev:app`) leave Bridge's workspace crates unoptimized so incremental rebuilds stay short (about 44 s, against 182 s for release). Four hot-path dependencies (`libsqlite3-sys`, `rusqlite`, `serde_json`, `sha2`) are compiled at `opt-level = 3` in [`src-tauri/Cargo.toml`](../src-tauri/Cargo.toml), and `[profile.test]` inherits them.

Measured offline on a Linux x86-64 machine (2026-11-29) against a 134 MB synthetic database from `perf_bench_generate_fixture` (1,500 visible chats, 50,000 background runs, 300,900 session entries; deepest chat 1,000 entries), opened through `store::open` without booting `BridgeCore` or `bridged`. Each runtime figure is the best of 3 to 5 repetitions in a single benchmark run, so treat differences under about 10% as noise. Entry appends are rolled back and exclude commit and fsync.

| Build | Clean `bridged` | Incr `bridged` | `store::state` app build / encode | `store::state` full build / encode | Forest snapshot (1k) build / encode | Entry append p50 / p95 | Frame normalize (6k frames) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev (no overrides) | 107.87 s | 43.94 s | 67.18 / 20.26 ms | 364.06 / 711.89 ms | 34.70 / 8.61 ms | 0.421 / 0.455 ms | 66.84 ms (11.14 us/f) |
| **Dev (4 hot crates `opt-level = 3`, chosen)** | **126.66 s** | **43.96 s** | **17.59 / 19.67 ms** | **170.75 / 692.86 ms** | **11.55 / 8.13 ms** | **0.218 / 0.233 ms** | **43.92 ms (7.32 us/f)** |
| Dev (`package."*".opt-level = 2`) | 268.88 s | 43.93 s | 15.47 / 19.64 ms | 163.90 / 686.88 ms | 10.54 / 7.94 ms | 0.191 / 0.206 ms | 34.06 ms (5.68 us/f) |
| Dev (`package."*".opt-level = 3`) | 290.31 s | 43.99 s | 17.20 / 19.61 ms | 164.88 / 689.07 ms | 11.21 / 8.22 ms | 0.198 / 0.218 ms | 33.64 ms (5.61 us/f) |
| Release (`--release`) | 331.80 s | 182.39 s | 15.16 / 0.76 ms | 94.86 / 33.37 ms | 9.25 / 0.32 ms | 0.165 / 0.176 ms | 9.80 ms (1.63 us/f) |

**Why the four-crate override stays:** optimizing every dependency at `opt-level = 2` adds 142 s to every clean `bridged` build (each fresh worktree or cold cache). In return, state and snapshot builds gain 1 to 7 ms and an entry append about 0.03 ms. Frame normalization gains the most, 43.9 to 34.1 ms per 6,000 frames (about 1.6 us a frame), and release is still 3.5 times faster than that, so most of its cost sits in workspace crates. JSON encoding does not move at all (19.67 against 19.64 ms) because `#[derive(Serialize)]` code is compiled into workspace crates; only release fixes it (0.76 ms). `opt-level = 3` for every dependency measures no faster than `opt-level = 2`. `sha2` stays in the list for history snapshot hashing, which this benchmark does not exercise.

**Daily driver:** do not use `bun run dev:app` or `bun run tauri dev` day to day. Even with the optimized dependencies, a debug `bridged` takes 20 to 26 times longer to encode JSON responses and about 4.5 times longer to normalize provider frames than a release build. Run a release bundle instead:

- **macOS:** install a release DMG, or build a local ad-hoc bundle with `bun run release:dmg:adhoc`.
- **Linux:** build a release package with `bun run tauri build --config src-tauri/tauri.linux.conf.json --ci` (see [`docs/linux-release.md`](./linux-release.md)).

`bun run prepare:daemon` is not a substitute: it only stages a release `bridged` in `src-tauri/binaries/` for bundling, and the next `bun run tauri dev` stages a debug one over it.

Re-run the runtime benchmark on a copied `bridge.db` (never the live file; take a copy with `sqlite3 -readonly live.db ".backup /tmp/bridge-copy.db"` first):

```bash
BRIDGE_PERF_DB=/tmp/bridge-copy.db \
  cargo test --manifest-path src-tauri/Cargo.toml --locked -p bridge-core --lib \
  perf_bench::perf_bench_build_profile -- --exact --ignored --nocapture --test-threads=1
```

That times the chosen dev profile. For the other rows, add one of these before `--`:

- Release: `--release`.
- Every dependency optimized: `--config 'profile.dev.package."*".opt-level=2'` (or `=3`). The four named crates keep their own `opt-level = 3`, because a named override wins over `"*"`.
- No overrides: `--config profile.dev.package.libsqlite3-sys.opt-level=0` and the same for `rusqlite`, `serde_json` and `sha2`.

Without a database copy, generate the synthetic fixture first. It refuses to overwrite an existing file:

```bash
BRIDGE_PERF_OUT=/tmp/bridge-perf-fixture.db \
  cargo test --manifest-path src-tauri/Cargo.toml --locked -p bridge-core --lib \
  perf_bench::perf_bench_generate_fixture -- --exact --ignored --nocapture --test-threads=1
```

## Comparing the desktop app with another one

`scripts/bench-desktop.mjs` launches macOS apps in turns and reports the time to the first window, and the CPU, wakeups and memory of each app while it sits idle in front. Use it to compare two builds of Bridge, or Bridge with another app. It stops when the Mac is busy (load average or GPU), and drops a round that became busy, because a background job can change every number.

```bash
node scripts/bench-desktop.mjs \
  --app "Before=/tmp/before/Bridge.app" --env "Before:BRIDGE_DATA_DIR=/tmp/bench-before" \
  --app "After=/tmp/after/Bridge.app" --env "After:BRIDGE_DATA_DIR=/tmp/bench-after" \
  --rounds 5 --idle 60 --json result.json
```

Quit the apps first, and give Bridge a scratch data folder, or it opens your own data. The window time is when a window is on screen, not when you can type. These numbers are for our own before and after. ADEMark's published ones come from its own harness and machine.
