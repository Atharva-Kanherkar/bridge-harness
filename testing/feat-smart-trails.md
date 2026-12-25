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

## Added in review

Remembered answers hold on every path:

24. A chat separated from any chat on a trail never joins it on its own: not by link, not by the sweep that follows forks, not by a plan made before the answer. A worker still follows the chat it works for.
25. A question is not asked when its answer is already known: the chat was taken off that trail, or was separated from a chat on it. "No" to a question that moved to a trail is also kept for the chat it was first about, and Ungroup keeps what was taken off the trail before.
26. A chat refused by a trail can still start one with a chat it shares something else with, such as its own fork.

What a model is shown and trusted with:

27. A chat is read only by its own harness. When that harness cannot run a hidden turn, links are all it gets. It never goes to another one instead.
28. A prompt names only chats of its own project that are still listed. A trail that also holds another project's chats shows none of their titles, pull requests or issues. A trail in a workspace without a project belongs to that workspace, never to Home.
29. A quote counts when it is whole words from what the chat or trail says and at least one of them says something. Bridge's own field names are not quotes.
30. Nothing is sent after grouping is turned off, not even the second turn of a read under way. What was already spent is still counted.
31. A proposal that could not be carried out is not checked: an archived trail, a remembered no, a chat that found a place meanwhile.

Carrying answers out:

32. The order of the answers does not matter. A chat that continues another new chat follows it to where that one goes.
33. Two chats that name each other move only when both are sure. A chat with an open question is not moved by another chat's answer.
34. One batch is written whole or not at all, and a batch that cannot be written still counts as a try.
35. Pull requests and issues that come with a chat the model placed are read from GitHub and watched like any other.

Links and memory:

36. Numbers that name nothing in the repository do not take a link's meaning away. Records that are real still make a list when there are more than three.
37. First messages are kept only for chats a pass still looks at.

Sidebar:

38. While searching or filtering, every section and trail starts open. Going to a chat opens the section and the trail it is in.
39. A trail's count is the number of chats it opens to.
40. A pinned chat still shows its question.
41. Grouping runs only while this sidebar shows trails. A question whose answer could not be saved comes back. Ungrouping the open trail leads to the list of trails.
