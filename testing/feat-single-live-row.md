# feat/single-live-row: test contract

A running turn has one live row in its transcript, for every agent. The rules
are stated in `docs/transcript-behavior-contract.md`, "One live row". Replaces
the Now card, the pulsing status word and the "needs the agent" marker.

## Functional Behavior

- L1. From Send to the end of the turn, at most one row is live and at most one
  thing moves in the transcript.
- L2. Thoughts before, between and after tool calls are in the run's own row.
  The row keeps its DOM node from the first thought to the finished line.
- L3. The live row names the running call, or "Thinking" with the thought's
  newest line. A name stays at least 400 ms; what came and went is not flashed.
- L4. A printing command shows its newest three lines, in a fixed height.
- L5. No live row while the agent's words arrive, or while a card waits on the
  reader. One returns 1.2 s after words stop, if the turn goes on.
- L6. Sending a message never wakes the last turn's run.
- L7. Stopping and Compacting context replace the step's name in place.
- L8. Finished: "Worked for", then what it did and how many steps failed. Red
  only when the turn ended on an error under the run. "Stopped after" when the
  reader stopped it.
- L9. The live counter, "Worked for" and the turn's caption use one measure,
  from the first thought.
- L10. Opened, a run lists its steps with a dot each and nothing moves. What the
  reader opened stays open. A failed run opens on its failures.
- L11. With thinking hidden, or tool calls hidden, there is still exactly one
  live row, and it says Thinking or Working.
- L12. Reduced motion: the same rows, and nothing moves.
- L13. The phone's rows do not change: `groupItems` is as it was.

## Unit Tests

- `src/transcript/liveRun.test.ts`: L2, L5, L6, L8 rules, and 400 random turns
  that lose, repeat or mix nothing.
- `src/useSteady.test.tsx`: L3 and L5 timing.
- `src/startupNarration.test.ts`: L5, L7 labels.
- `src/turnChanges.test.ts`: L9.
- `src/components/AgentConversation.transcript.test.tsx`: L2 to L8, L10, L11.
- `src/components/AgentConversation.toolCalls.test.tsx`: L11.
- `src/components/AgentConversation.motion.test.tsx`: L1.
- `src/components/AgentConversation.reducedMotion.test.tsx`: L12.
- `src/transcript/golden.render.test.tsx`: the same rows for every agent.

## Manual

- Replay a turn in the browser and log every frame: never two live rows or two
  moving marks, and the row's top does not change while it is live.
