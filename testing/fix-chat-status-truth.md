# Contract: a chat says "needs you" exactly while an agent waits

Branch `fix/chat-status-truth`.

## Functional behavior

- An agent can have several requests open. The chat, or the worker, stays
  `waiting` until the last one is answered, whoever answers it: a click, the
  permission policy, the composer or the provider itself.
- Answering one request while another is open raises the open one again in the
  attention ledger, so the mark, the badge and the banner follow it. This holds
  for either order of answers, also when both were already seen.
- A worker takes an answer to each of its requests.
- A turn end, a Stop, a provider error, a process exit and a Bridge restart
  close every permission and question left open. A request whose answer is on
  its way when the turn ends is left to that answer.
- A typed answer takes the same claim as an answer on the card.
- A request has one outcome in history. If a Stop or a process exit closes it
  while its answer is being sent, that outcome stays. The same holds when a
  subagent ends. No claim stays `settling` after its request has an outcome, and
  a grant the policy sent is still in the audit list.
- A closed request takes no answer, so one from a stale card never reaches the
  next process.
- A Bridge approval (write scope, prompt change) outlives its turn and is
  closed only by its own answer.
- An answer recorded after the turn ended does not mark the chat as working.
- A new turn frame or a typed message does not end a wait.
- A refusal that names no request does not close requests still open.
- "Turn completed" adds how many agents the chat started are still working.

## Interface

- A chat's row reads "needs you" while one of its workers waits, also after the
  person looked at the request.
- In the Active list a chat that waits has a still warning dot, not a pulse.

## Tests

- `pending_requests::tests`, `attention::tests`, the permission policy tests in
  `live_turn.rs`.
- `BridgeSidebar.running.test.tsx`, `attentionCopy.test.ts`.
