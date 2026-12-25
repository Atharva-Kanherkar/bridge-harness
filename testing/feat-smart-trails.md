# feat/smart-trails

Locked before implementation. One opt-in choice, **Group by: Trail**, that lets trails make and fill themselves and turns the sidebar into the list of what needs you.

## Off is off

1. With no saved choice, grouping is off: no trail is made, no chat is read by a model, and the sidebar renders as before.
2. Turning it on and off again leaves every chat where it was. Trails already made stay on the Trails screen.
3. Only chats a person started are ever read: never a worker, an internal pass, an archived chat or an incognito chat.

## Exact links

4. Two chats that share an attached pull request, or that name the same pull request or issue in their first message, become one trail. So do a chat and its fork.
5. A first message naming more than three is a list and links nothing.
6. A bare `#123` counts only when that number is already known in the project's repository. `owner/repo#123` and links always count.
7. A chat that matches one open trail joins it. A chat that matches two joins neither.
8. A second pass over the same records changes nothing.
9. The new trail is named after the chat that did the work, never "PR #12" when a better name exists.

## Placement by a model

10. It sees only chats that exact links did not place, in one project at a time, with tools off.
11. Sure joins. Unsure asks. Null leaves the chat loose.
12. An answer is sure only when its two quotes are really in the two records. An unknown id, the chat itself, or a dismissed pair is dropped.
13. A failed or unreadable answer places nothing and is retried at most three times.
14. No more than 200 chats are read in 24 hours.
15. Text inside a chat never moves another chat.

Added while testing on real chats, where a certain answer was wrong too often:

- A proposal is checked by a second turn that sees both sides in full, with their dates. "Same" keeps the answer, "unclear" asks, "different" drops it. Without a readable verdict nothing moves and the chat is tried again.
- A recurring task never joins its earlier run.

## Remembered answers

16. Undo on a chat, "No" on a question, and "Ungroup" on a trail each stop the same grouping from ever coming back on its own.
17. Every automatic change is announced once. The first run over old chats is not announced.

## Sidebar

18. Sections in order: Needs you, Moving, Loose chats, Quiet, Done. Quiet and Done start folded. Empty ones do not show.
19. A trail needs you when one of its chats waits, failed or is cut off, when a check failed, or when an open pull request passed its checks and nothing on the trail is running.
20. A shipped trail is Done, unless one of its chats is running or waiting.
21. Every visible chat appears exactly once, pinned chats included.
22. Search and the status and agent filters still find every chat.
23. The hint shows at most once, only when exact links alone would make at least two trails, and never when grouping is on.

## Live eval (gated, `BRIDGE_TRAILS_EVAL=1`)

`trails::place_eval::live` runs `trails/eval_data/cases.json`, and `held_out.json`, which was written after the prompt was settled, through the shipped prompt and gate.

| Measure | Gate |
|---|---|
| Automatic joins that are wrong | none on cases labelled null, and at least 95% right overall |
| Chats that belong somewhere and are joined or asked about | at least 80% |
| Questions asked about chats that belong nowhere | at most 10% |
