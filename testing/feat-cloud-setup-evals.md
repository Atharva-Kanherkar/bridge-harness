# Cloud setup evals (Bridge Cloud, step 1)

Plan: Bridge note "Bridge Cloud Agents: how it works and what we build", sections 5 and 10.

## Question

Given only a repository, can a setup agent in a fresh microsandbox VM write a
recipe (install commands + check commands) that a second fresh VM can replay,
with no human help?

## Harness

`factory/sandbox_setup_evals.rs`, an ignored live test:

```sh
BRIDGE_SETUP_EVALS=1 \
BRIDGE_SETUP_EVAL_REPOS=owner/a,owner/b \
BRIDGE_SETUP_EVAL_OUT=~/.cache/setup-evals/out/<round> \
cargo test -p bridge-core --lib setup_evals -- --ignored --nocapture
```

Optional: `BRIDGE_SETUP_EVAL_RUNS` (default 1), `BRIDGE_SETUP_EVAL_PARALLEL`
(default 3), `BRIDGE_SETUP_EVAL_MODEL` (default `sonnet`).

Credentials. A token copied from this Mac's Claude login is revoked within
minutes by the host's own login refresh. Relay mode avoids that:
`BRIDGE_SETUP_EVAL_RELAY_PORT` and `BRIDGE_SETUP_EVAL_RELAY_TOKEN` (a Bridge
`[secret:...]` placeholder for a `claude setup-token` token). The VM is
allowed one host port (`allow@host:tcp:<port>` ahead of `deny@host`), where
a relay forwards to Bridge's credential proxy. The VM only holds the
placeholder.

Per repo and run:

1. **Agent VM.** Fresh VM from `node:22-bookworm` (4 CPUs, 8 GiB, 40 GiB
   root disk via `--root-disk`), guardrail egress (public
   internet, no host, no metadata, no private ranges), Claude Code with the
   OAuth token as a placeholder only. The agent ends with one
   `bridge-setup-recipe` JSON block.
2. **Replay VM.** Another fresh VM, same egress, **no secrets, no agent**.
   Bridge runs the recipe's install then check commands, each in a fresh
   `bash -lc`.
3. **Repair.** A failed replay goes back to the agent once, in a fresh VM,
   with the failed step and its output. The record keeps both verdicts.

## Verdicts

| Agent says | Replay | Verdict |
|---|---|---|
| `ready` | every install and check exits 0, checkKind `tests` | `proven_ready` |
| `ready` | every install and check exits 0, checkKind build, lint, syntax or none | `proven_ready_no_tests` |
| `ready` | anything else | `false_ready` (worst outcome) |
| `ready_with_failures` | installs exit 0, checks ran | `proven_partial` |
| `ready_with_failures` | anything else | `false_partial` |
| `needs_secret` | installs exit 0 | `needs_secret` |
| `needs_secret` | an install fails | `needs_secret_install_broken` |
| `failed` | not replayed | `failed` |
| no parsable block | not replayed | `no_recipe` |
| agent crashed or timed out | not replayed | `agent_error` |
| VM failed to boot | not replayed | `infra_error` |

Scored afterwards against `expected.json` in the output directory (written
by hand from each repo's CI before the run).

## Must hold on every run

- The VM never sees the token: zero redactions in any output, and no output
  contains the token.
- Every VM is torn down, pass or fail.
- Nothing is pushed anywhere. The agent's tracked-file changes are recorded,
  not exported.
