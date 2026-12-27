# Bridge Bench: mutation and fuzz results

The contract is in [`feat-bridge-bench-core.md`](feat-bridge-bench-core.md).
Measured on macOS (Apple silicon, 12 cores, shared with other builds) on
2026-12-25 and 26, with `BRIDGE_REQUIRE_SANDBOX=1`.

## Mutation

```bash
MUTANTS_JOBS=1 scripts/mutants-bench.sh '455e905363ab^'   # the whole module
```

| File | Compile | First pass: caught / timeout / missed | Now: caught / timeout / missed | Do not compile |
| --- | --- | --- | --- | --- |
| `grade.rs` | 126 | 125 / 1 / 0 | 125 / 1 / 0 | 11 |
| `mining.rs` | 112 | 112 / 0 / 0 | 112 / 0 / 0 | 23 |
| `models.rs` | 44 | 38 / 6 / 0 | 44 / 0 / 0 | 3 |
| `replay.rs` | 81 | 72 / 6 / 3 | 77 / 1 / 3 | 6 |
| `report.rs` | 28 | 28 / 0 / 0 | 28 / 0 / 0 | 0 |
| `runner.rs` | 56 | 46 / 9 / 1 | 55 / 0 / 1 | 23 |
| `session.rs` | 50 | 47 / 2 / 1 | 50 / 0 / 0 | 7 |
| `store.rs` | 73 | 72 / 1 / 0 | 73 / 0 / 0 | 14 |
| **Total** | 570 | 540 / 25 / 5 | 564 / 2 / 4 | 87 |

Caught: 94.7% in the first pass, 98.9% now.

Percentages are of the mutants that compile. A timeout is counted apart from
caught: the bench tests did not end within 300 s.

The first pass ran in parts, because the machine ran out of memory once: 236
mutants with two jobs, then one file at a time with one job. The mutants it
left were run again after the tests below were added, with `MUTANTS_RE`.

What the first pass led to:

- `mining.rs` `task_id`: nothing compared the ids of two tasks. Now a test does.
- `session.rs` `Spend +=`: `Meter` always adds twice, so a wrong sign cancels
  out there. Now a test adds two spends directly.
- 19 timeouts were two runner tests that waited without a limit for an agent
  that never started. They now fail as soon as the run ends without one.

### Survivors, and why no test catches them

Two time out because the change makes the code loop for ever:

- `grade.rs` `parent` returning a fixed name: the walk to the root never ends.
- `replay.rs` `converse`, `corrective_turns += 1` to `*= 1`: the count stays at
  zero, so the limit on follow-ups is never reached.

Four are missed:

- `replay.rs` `remove_tree`, `attempt > 0` to `== 0` or `>= 0`: only when it
  waits and unlocks folders between attempts changes. The copy is deleted all the same.
- `replay.rs` `json_object`, `start < end` to `<=`: one byte cannot be both
  `{` and `}`, so the two are never equal.
- `runner.rs` `start`, free space `<` to `<=` the minimum: differs only on a
  disk with exactly 5 GB free.

### Not mutated

- `RegistryHarnesses` starts the real agent CLIs, which need a sign-in.
- `Copy::install` runs the repository's package manager, which needs the
  network. One test does install, from folders inside the repository.

## Fuzzing

```bash
cd src-tauri/bridge-core/fuzz
cargo +nightly fuzz run --sanitizer none --dev <target> corpus/<target> seeds/<target> -- -max_total_time=300
```

On 2026-12-26, no crash in the final runs:

| Target | Runs | Seconds |
| --- | --- | --- |
| `bench_mining` | 111143 | 301 |
| `bench_grade` | 309320 | 301 |
| `bench_wire` | 2512178 | 301 |

An earlier `bench_mining` run stopped after about 73,000 inputs. A request that
holds a secret is stored with a random label in its place, so the target's check
that a chat is decided the same way twice failed. Bench never compares that text:
task ids come from the chat and its commits. The target now ignores the labels,
and the input is kept as the seed `secret`.

`.github/workflows/bench-fuzz.yml` runs the same three every week, by hand, and
on pull requests that touch what they reach. It has not run on GitHub yet.

## Still not covered

- Linux. The tests that need the sandbox return early where Landlock does not
  work. Only the macOS CI job sets `BRIDGE_REQUIRE_SANDBOX=1`, because we have
  no evidence that Landlock works on the Linux runner.
- Real models. Every agent and judge in these tests is scripted.
- No AddressSanitizer: the fuzz targets check logic in safe Rust.
