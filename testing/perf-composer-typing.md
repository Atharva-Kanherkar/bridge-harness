# Composer typing under load: test contract

Typing in the chat composer lagged once a chat grew long or several chats
streamed at once. A production build in headless Chrome with 100 chats, 12
streaming, 1,000 turns in the open chat and its reply streaming put the
keystroke-to-paint p95 at 88 to 120 ms, with 63 long tasks in 60 keystrokes.
Each keystroke rendered all of App synchronously, and every streamed frame
did the same, so a key waited behind the frame being drawn. This contract
fixes what the change must keep and what it must prove.

## Functional behavior and tests

- **Typing is local to the composer.** `ComposerPill` keeps the draft in its
  own state, renders only itself on a keystroke and hands the text to
  `onChange` in a transition. Tests: `ComposerPill.typing.test.tsx`.
- **An action always reads the text in the box.** Enter, Tab, Escape and the
  arrow keys first hand the owner the latest text synchronously, so a send or
  a menu never reads an older draft, even in the frame the last key landed
  in. Tests: "sends the text in the box when Enter lands before the owner
  caught up", "hands the owner the box's text before a menu key reaches it",
  "does not hand the owner anything for an ordinary key".
- **The owner's echo never clobbers newer typing; the owner's own edit
  wins.** A `value` that matches an earlier keystroke is ignored; any other
  `value` (a picked command, a send clearing the box, another chat's draft)
  replaces the box. Tests: "keeps newer typing when the owner echoes an
  older keystroke", "takes the owner's own edit over the box".
- **The caret is reported only when it moves, in a transition.** Test:
  "reports the caret only when it moved".
- **A chat switch saves the newest draft.** App stores the composer ref's
  text, not the render's, for the chat being left.
- **Streamed frames and clock ticks render as transitions.** App's display
  scheduler and live replay deliver events in `startTransition`; `useNow`
  ticks in one. A keystroke goes first. Tests: `useNow.test.tsx`, and
  `App.instantSend.test.tsx` (the optimistic bubble still hands over to the
  delivered row).
- **A live frame redraws only what it touched.** Rows keep last render's
  objects when they say the same thing; the transcript is cut into blocks of
  40 rows, each its own presence group, and a row stays in the block it was
  first drawn in when history lands above. The fan-out context keeps its
  value when the fan-outs did not change. Tests:
  `AgentConversation.liveFrame.test.tsx` (300 history rows, streaming reply:
  zero history rows re-render per frame), `src/transcript/blocks.test.ts`,
  `workerFanOut.test.ts` ("comparing fan-outs across live frames"), and the
  existing `AgentConversation.history` and `AgentConversation.scroll` suites.
- **Turn times format once.** `formatTurnTime` uses cached
  `Intl.DateTimeFormat`s and a per-day cache, and says the same as before.
  Tests: `turnChanges.test.ts` ("formatTurnTime").
- **Sidebar rows skip renders without going stale.** `ChatRow` is memoized
  on stable actions that call the newest handlers. Test:
  `BridgeSidebar.interaction.test.tsx` ("opens a chat through the newest
  handler after the sidebar re-renders").
- **Mission Control tiles and agent chats pass stable handlers** to the
  transcript, so their rows skip renders too.

## Measurement

`scripts/bench-composer-typing.mjs` types 60 keys, 80 ms apart, into the
browser mock's composer under `?mockLoad=` (parsed by `parseMockLoad`, tested
in `api.test.ts`) and prints Event Timing quantiles, synchronous work per
keystroke and long tasks. Pass: on the heavy load
(`chats:100,running:12,turns:1000,live:1`) no keystroke over 50 ms and no
long tasks; on the default load, synchronous work per keystroke under 1 ms.

## Out of scope

Native style, layout and paint after a keystroke, framer-motion's own
measurement, and the transcript's first mount.
