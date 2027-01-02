# Compaction and resume

Bridge distinguishes stored history, provider-native context, and projected restoration context. Persisting an entry does not mean it is injected into a provider thread.

## Restoration modes

| Mode | Meaning |
| --- | --- |
| `hot` | The adapter process is still running. |
| `native` | The provider can resume its stored thread or session ID. |
| `checkpoint_restored` | Native resume is unavailable or failed, so Bridge starts fresh with a validated projection. |
| `fresh` | The task intentionally starts without prior conversation context. |

Native capability is discovered from the installed harness. A failed native resume is recorded before checkpoint fallback; Bridge never labels a fresh process as natively resumed.

## Model switches

A switch inside one app (Opus to Sonnet on Claude Code, or between Codex models) keeps the provider thread: the next turn resumes it under the new model. Anything else needs a handoff, and the rules for it are:

- **A switch does not compact anything.** It hands the conversation over. When all of it fits the incoming model's budget, Bridge hands over all of it and asks for nothing else.
- **A long chat also gets a handoff note.** When the history does not fit, and the outgoing process is still alive, Bridge asks that process for a note in the background (`handoff_note`, `switch_summary`). The chat does not wait: the next message can be sent at once. The note has its own life. It is not the chat's pending compaction, so a `/compact`, an effort change or a restart of the new model does not touch it. Going back to the note's own thread, a newer note, or the end of the chat stops it.
- **The note is a checkpoint, never a boundary.** The outgoing model saw its own thread, not the whole chat: after a round trip it may have seen two turns. So its reply lands as a plain `checkpoint` that names its switch (`switchItemId`), and the stored history still fills the tail under the usual budget. It never writes a `compaction` entry or moves the head. A note that lands after the new model has started goes to it once, with the next message. It is held in memory until then, so a restart of Bridge before that message leaves the note in the chat but does not deliver it.
- **A failed note changes nothing.** No reply, no JSON, a timeout (90 seconds) or a stopped process records a hidden `handoff.note_failed` entry and nothing else. The stored history is the handoff. (A reconstructed checkpoint glued from the last twelve messages used to be committed as a boundary here, which turned a two-hundred-message chat into one paragraph.)
- **Going back resumes the thread the chat left.** Every switch that leaves a provider thread records it in `session_provider_threads`, under its continuation key (the app plus the home its account reads threads from) and the last forest sequence it saw. A later switch to the same app and account, on an adapter with native resume, puts that thread back on the session and plans a native start. No summary is asked for.
- **The returned thread gets only what it missed, once.** Its first native start adds a `conversation_since_you_left` section to the session-context frame: the messages and worker results after its recorded sequence, oldest first, within the restoration budget. It rides beside the next message, never in the system prompt, so the resumed thread's prefix is unchanged. If the resume fails, the remembered thread is forgotten and the ordinary checkpoint-restored projection carries the whole history.
- **Bridge writes its own header, with no model.** Most switches have no summary to wait for: the old process was reaped, or the provider is out of quota, which is often why the person switched. So every handoff carries a facts block Bridge builds from stored history (`handoff_facts`): `goal:` (the latest ask), `started with:` (the first ask, only when the tail no longer reaches it), `files touched:` (file-change tool calls, worker results, artifacts and the newest checkpoint's list, newest first, at most 15), and `links:` (GitHub and GitLab pull requests, merge requests and issues seen in messages and tool calls, newest first, at most 8). A model summary, when one lands, comes first and the facts follow. The block is at most 4 KiB and its room is reserved before the tail is cut, so the whole handoff stays within the incoming model's budget. Git status is not read: the handoff is built under the database lock, and the new model can run it itself.
- **The tail carries tool facts, not tool output.** The tool calls between two messages ride as one `tools:` line: what ran and how it ended (`ran \`cargo test\` (exit 101)`), which files a tool wrote, a tool's name and target. A line names the newest six calls of the run in at most 480 bytes, after a count of the earlier ones. Facts are scrubbed before they are clipped. Tool lines spend the same budget and do not count as messages. The delta a returned thread is handed carries them too.
- **The handoff says where the rest is.** When the tail could not carry every message and the chat is a top-level chat, the facts block ends with `earlier: N older messages are not in this handoff; call chats_history with before=S to read them, tool output included.` `chats_history` pages the chat's own history, scrubbed ([chat history tools](chat-history-tools.md)).
- **An account change on the same app carries the thread.** Two accounts that read threads from different homes used to hand over like two different apps. Now, on Claude Code and Codex, Bridge copies the thread's transcript into the new account's home before the switch commits (Claude: `projects/<folder>/<id>.jsonl` under the config folder; Codex: the rollout under the shared home, at the same relative path) and the next turn resumes the same thread natively, with no summary asked for. The copy goes to a temp file and is renamed into place, never outside the destination home, and a destination newer than the source is kept. If the copy fails, the switch records `session.thread_carry_failed` and takes the ordinary handover. OpenCode keeps threads in its own store and still hands over.
- **The chat shows one line: "Switched to Opus 5.6".** It is the same line for each route above. A second line appears only when the new model did not get the whole conversation: "Older messages were summarised" when there is a note or a summary, and "Only recent messages carried over" when there is not. A click on the line shows the rest: the previous model, how many messages were carried, the window sizes, and the note or why there is none. The note's result is told on this line, never on a row of its own. The stored text of the event still describes the handoff in full.
- **The ledger records the handoff.** A checkpoint-restored start stores the compiled prompt that carried `restoration_context`, so `prompt_compilations` shows the real variable bytes. Its stable prefix hash is unchanged, so the hot-process check is unaffected.

### Switching or delegating

Switching the chat model is for continuing the same conversation with a different model. For one task on another model, delegate it to a worker instead: the chat keeps its own thread and context, and the worker gets a brief and returns a typed result. A switch to another app always costs something (a fresh thread, or a resumed one that missed part of the chat); a delegation costs neither.

## Compaction ownership

**Within a live process the harness owns its context window. Bridge does not compact it.** Bridge owns the durable record of what the harness did, and it owns the checkpoint that survives the process.

This is a decision, not an accident. The harness is what talks to the model, so it is the only layer that can shrink the request it sends, and all three managed harnesses already do:

| Harness | Reports its own compaction as | Accepts a compaction command |
| --- | --- | --- |
| Claude Code | `compact_boundary` system message, with `trigger`, `pre_tokens`, `post_tokens` | a `/compact [focus]` slash command on the input stream |
| Codex | a `contextCompaction` thread item (`thread/compacted` is deprecated) | `thread/compact/start`, whole conversation only |
| OpenCode | a `session.compacted` event (2.x: `session.compaction.ended`) | `POST /session/{id}/summarize` (2.x: `POST /api/session/{id}/compact`, no model needed), whole conversation only |

Three facts settled it. Bridge's own pressure trigger had never fired: of the successful compactions in a month of real use, every one was a phase boundary, a model switch, or a shutdown. A Bridge checkpoint frees no provider tokens, because committing one writes forest entries and moves the session head without touching the adapter. And making it free tokens would mean restarting the process to replay a shorter history, which discards the native session and the prompt-cache prefix that native resume and the byte-stable system prompt exist to preserve.

So the two layers divide cleanly:

- **The harness** decides when its live window is full, compacts it, and reports the boundary. Bridge normalizes that report into a durable `context.compacted` entry and draws the "Context compacted" line from it. The line is never drawn from a Bridge checkpoint, because a checkpoint on a hot session does not shrink the provider's context.
- **Bridge** decides when history needs a semantic summary that outlives the process, and writes a checkpoint. A checkpoint is a cold-start payload: `ContextProjector` consumes it when a session starts fresh or hands off to another model. On a hot session it is bookkeeping, and the UI says "Summary saved" rather than claiming the context shrank.

While a native compaction runs, the transcript says so. Bridge normalizes the harness's own start signal (Claude's `compacting` status, Codex's `contextCompaction` item opening) into `context.compacting`, and announces the same event itself when it forwards `/compact`, because OpenCode reports only the boundary. The event is live only: the store writes no row for it, since a stored "compacting" is a claim history could never retract if the boundary never came, and a replay has no use for it. The transcript draws it as the status row's label ("Compacting context…", in place of "Thinking") from the earliest unsettled announcement until the boundary or the end of the turn, whichever comes first. It is never a row of its own, so the line the transcript keeps is still only the boundary. A Bridge checkpoint that is asked for shows the same label, from its request until it settles.

A native compaction never begins, cancels, or satisfies a Bridge compaction, and never moves the active branch. The two records sit side by side in history: one says the provider's window shrank, the other says Bridge summarised the conversation.

`/compact` is forwarded to the harness when the harness has a compaction command. Where that command takes no focus, the focus is reported as not applied rather than dropped in silence. A harness with no compaction command falls back to a Bridge checkpoint.

### What the chat shows, and how a compaction ends

Bridge stores a compaction as up to four entries (`compaction.requested`, `checkpoint`, `compaction`, and the `branch.summary` that starts the retained part). The chat shows one line for all of them. `foldContextRows` does this when it reads the entries, so older chats get the same line with no migration.

A failure is shown only to a person who asked for the compaction, and only until a later one is asked for or finishes. A failure of a compaction that Bridge started is recorded and not shown: the history is intact, and there is nothing for the person to do. A compaction that the person stopped is not a failure.

Retry and `/compact` are one path (`compact_for_person`): the harness's own compaction when it has one, and a Bridge checkpoint when it does not.

Every request ends. A reply, a failure or a stop settles it. A request with no answer in time is given up (300 seconds for one that a person asked for), and a request left open by a process that is gone is closed when Bridge starts or when the chat starts again. Until a request settles, no other one can start, so one that never ended would block the chat's compaction for good.

Rust's compaction controller decides when a checkpoint is needed. The session being compacted authors its own semantic checkpoint because it owns its decisions, risks, and incomplete work. The orchestrator receives typed worker results and checkpoints, not raw worker transcripts.

Checkpoints are triggered at phase boundaries, before suspension or model downgrade, before risky native resume, or on manual request. They are suppressed during tool calls and approvals, for short-lived workers with valid final results, and when no meaningful work occurred since the last boundary.

The `ContextPressure` trigger stays reachable only where Bridge is the sole owner of the window: a harness that reports a context gauge and has no compaction of its own, which today means the agent-protocol harnesses. A direct chat never gets an automatic Bridge checkpoint, and that exclusion is deliberate rather than an oversight. Its harness owns the live window, so Bridge has no pressure to relieve, and its boundaries are the four above.

Early compaction is the one case where Bridge asks for a native compaction on its own. It applies only to a top-level direct chat of a harness whose runtime reports native compaction, which today means Claude, Codex and OpenCode: orchestrators, workers and workflow sessions never get one, and a harness with no compaction command gets the `unsupported` suppression. After a turn of such a chat ends, the maintenance sweep waits 20 seconds, then compares the window reading of the turn with the threshold. If the reading is at or above the threshold and the chat is idle, Bridge sends the harness its own compaction command, with no focus. This is the same call that a manual `/compact` makes. Idle means: no send that runs, no open approval, no open tool, no live child and no queued input.

Early compaction itself never starts a Bridge checkpoint. A stop of a warm direct chat, which has a live harness process, can still run a Bridge checkpoint turn. A send while an early compaction runs takes the same route as a send while a manual `/compact` runs. The default send stops the compaction and delivers the text.

The threshold is 300,000 tokens, one count for each model. It is 30% of a 1,000,000 window, about 63% of 475,000 and 75% of 400,000. A model with a window below it never reaches it, and the compaction of the harness covers that model. A reading above its own window is not trusted and never fires. The value comes from 30 days of the usage ledger: a Claude turn cost 0.97 USD below 100,000 tokens and 5.29 USD above 700,000. Bridge keeps an attempt record for each early compaction and settles it from the boundary, from the end of the turn, or after 300 seconds. A Claude boundary gives token figures before and after the compaction. Claude can leave `postTokens` out, so `boundary_post_tokens` can be null. A Codex boundary gives no figures. So the record compares the trigger reading with the next reading of the chat, which has the same base for each harness. After a failed attempt, or a next reading still at or above the threshold, Bridge makes no other attempt on that launch of the process.

A global switch controls the trigger, and a chat can opt out. The switch is on by default: no stored row means on, and a saved off switch stays off. With the switch off, this feature makes no new attempt and sends no command. An attempt that is open already can still settle, and its next reading can still fill.

### The live eval

The live eval plays one scripted chat two times on a real harness: with the switch on, and with no switch. Each run costs real tokens, so the test has the `#[ignore]` mark and needs a gate value.

The gated eval starts real chats with full access in a temporary fixture directory. It uses the provider logins and the user settings of the person who runs it, for example the Claude user hooks and the Codex home. Run it only on a development machine.

Run it from the root of the repository:

```bash
BRIDGE_EARLY_COMPACTION_EVAL=1 cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core --lib early_compaction_eval::live -- --ignored --nocapture
```

These values change the run:

- `BRIDGE_EARLY_COMPACTION_EVAL_HARNESS`: `claude` or `codex`. With no value, the eval runs the two harnesses, one after the other.
- `BRIDGE_EARLY_COMPACTION_EVAL_MODEL`: the model of the chat. The defaults are `claude-haiku-5-5` and `gpt-6.2-sol`. Set the harness too when you set a model.
- `BRIDGE_EARLY_COMPACTION_EVAL_ONLY`: `claude`, `codex`, `on` or `off`. It runs one harness or one arm. A run of one arm writes the figures, but it gives no verdict.
- `BRIDGE_EARLY_COMPACTION_EVAL_REPORT_DIR`: the directory of the report. The default is `bridge-early-compaction-eval` in the temp directory of the system.

The workload is `testing/evals/early-compaction/workload.json`. Turns 1 to 3 give three rules in the chat only. Turns 4 to 10 read large data files, so the window goes past the threshold. Turns 11 to 14 need the rules. Each of these turns gets 1 point when its check command passes, and 1 point when its file obeys each rule. The maximum is 8 points for each arm. The check has half-even ties that `Math.round` and `toFixed` fail, and it needs a `LedgerError` with an UPPER_SNAKE code. The rule check reads the file with no comments, except for the header line.

The chat can write each file of the fixture, so the eval does not trust the copy of `check.mjs` in the chat directory. It writes the `check.mjs` text of the workload to a new temporary folder and runs that copy, with the chat directory as the working directory. Before each score, it compares `src/money.js` and `src/errors.js` with the bytes of the workload. If the chat changed or removed one of them, the arm fails with `fixture_changed`.

The two arms of one harness run at the same time, each with its own data directory. After each turn, the two arms wait until the due mark has a final decision, or until the warm limit. An open attempt gets up to the settle limit. The eval adds the tokens of each chat from `usage_ledger` after the last turn. Then it stops the harness process with no checkpoint turn, so no checkpoint row goes into the sums.

A harness passes when all of these are true:

- The two arms finish each turn.
- Arm `on` has at least one `compacted` attempt. On Claude, that attempt has `boundary_pre_tokens`.
- On Claude, each dispatched compaction request, with any outcome, has a ledger row with tokens above zero before the next send. If one request has no such row, the harness fails with `compaction_usage_unobserved`.
- On Codex, each sent compaction request, with any outcome, has a trigger reading. If one request has no trigger reading, the harness fails with `compaction_usage_unobserved`.
- The score of arm `on` is at least the score of arm `off` minus 1, and arm `off` scores at least 6.
- The input total of arm `on` (uncached, cache write and cache read) is less than the total of arm `off`.

On Codex, the harness does not report the tokens of a compaction request. The eval adds the trigger reading of each sent attempt one time as uncached input, in the column `compaction estimate (not observed)`. A sent attempt has a dispatch time or the outcome `compacted`. The figure is an estimate and not a bound: Codex can send one compaction request again, and a dispatched attempt can end with no boundary. So the eval cannot find whether arm `on` used fewer tokens. If the observed input of arm `on` is not below arm `off`, the harness fails. If it is below, and each other part of the bar holds, the verdict is `INCONCLUSIVE`, not a pass. An `INCONCLUSIVE` verdict does not fail the test. The rubric score does not change.

The report is a Markdown file and a JSON file. It holds the raw sums, the points of each turn, the attempt rows and the verdict. The price from `usage_pricing` is a side figure, and it is not part of the bar. A model with no rate shows `no rate`. Each arm runs one time, so the figures are noise-prone. On Codex, the resend of the skills list (about 10,000 tokens) adds noise to the sums.

### What the model is asked for

A checkpoint request asks the session for meaning only: a summary, the decisions taken, the files touched, and what is still open. Bridge fills the bookkeeping itself, so the schema version, the source agent, the first retained entry, the token count, and the reason are never echoed by a model and can never be echoed wrongly. The reply is read by extracting its first JSON object, so a fenced block or a sentence of preamble parses.

Checkpoints and compaction boundaries are immutable forest entries. Original events remain stored. Validation failure gets one same-session repair; a dead process may use a recovery worker, whose result is explicitly marked reconstructed.

Schema validity is not enough for an agent-authored checkpoint. Before committing a boundary, Rust independently scans the active SQLite branch since the previous completed compaction and deduplicates durable worker decisions and file evidence. That evidence is given to the model in the request, so the first attempt already knows what it must account for.

An evidence gap is repaired rather than fatal. Rust appends the missing decisions and files to the checkpoint and stamps `provenance: "agent+controller"`, so the record says plainly which parts the model wrote and which parts Bridge supplied. A checkpoint that already accounts for its evidence keeps `provenance: "agent"`. Successful verification and its evidence counts are committed atomically as a `checkpoint.evidence_verified` audit event; reconstructed checkpoints continue to identify their independent provenance explicitly.

What remains a failure is a reply that never arrives, times out, or contains no JSON object at all. Malformed shape and mismatched bookkeeping are no longer failure modes, because the model is no longer asked to produce either.
