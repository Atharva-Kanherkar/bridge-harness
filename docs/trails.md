# Trails

A trail is one page per piece of work. It lines up the issues, chats, notes
pages, pull requests and drafted messages that belong to that work, in time order,
says what waits on the person, and starts the next chat already carrying it.

## Model

A trail is a read model over records Bridge already keeps. It stores only:

| Table | What it holds |
|---|---|
| `trails` | id, title, optional project, created/updated/archived times |
| `trail_members` | `(kind, ref)` pointing at a GitHub issue (URL), chat (session id), notes page (page id), pull request (URL) or draft (outgoing id), plus who added it |
| `trail_dismissals` | records the person took off a trail, so they never come back on their own |
| `issue_snapshots` | the last read of each issue member: state, labels, body, last five comments, the PRs that close it |
| `trail_issue_links` | hard links between a PR URL and an issue URL, from either side |
| `trail_pr_link_reads` | which PRs' closing references were read, and when |
| `trail_separations` | pairs of chats a person said are not one piece of work |
| `trail_suggestions` | open "is this chat part of that?" questions, one per chat |
| `trail_placements` | which chats a model has read, what came of it, and what it cost |

`PRIMARY KEY(kind, ref)` keeps every record on at most one trail. Removing a
member or archiving a trail changes no chat, page, PR link or draft.

Everything a page shows (timeline, state, stage, open items) is derived on
each read in `trails::timeline`. Notes live in their own database, so callers
read them into a `NoteSnapshot` before taking the core database lock.

## Issues

Bridge has no other issue store, so a trail keeps its own: "Add issue" on a
trail page takes the issue's link, `owner/repo#n`, or `#n` when the trail has
a project. The core reads it with `gh issue view --repo`, from any folder,
stores the snapshot, and refuses an issue `gh` cannot read. The member is the
issue's canonical URL. Issues sit first on the timeline and in the brief
(body clipped to 8 KB, the last five comments to 1.2 KB each), count toward
the Plan stage, and never make a trail need the person.

Links come from both sides: the issue's `closedByPullRequestsReferences`, and
a separate trail-only `gh pr view --json closingIssuesReferences`. That field
is never added to the chat PR card's own `gh pr view`, because `gh` refuses
an unknown `--json` field and an older `gh` would lose every card.

## Fresh pull request state

The GitHub poller writes what it reads (state and checks) to every chat row
of that PR before it publishes `GithubChecksChanged`, and the trail loop
arms the poller for every open PR on an open trail, at start and after each
sweep. So a red check moves a trail to Needs you, and a merge moves it to
Shipped, with no chat or trail page open: within one poll (15 s while checks
run, 2 min otherwise) plus the 1.5 s debounce. A failed read stores nothing.

## Automatic adds

`trails::auto::sweep` follows hard links from every chat on an open trail:
a PR attached to it, a draft it wrote, a notes page linked to it or written
by it, a chat forked from or spawned by it; and from its PRs and issues: an issue a member
PR closes, and a PR attached to any chat that closes a member issue. Rules
repeat until nothing new joins. No model takes part in these. After each
sweep the loop reads, outside the database lock, issue members with no
snapshot and PR members whose closing references were never read, then
sweeps again if a link landed. A failed background read waits ten minutes;
Refresh on the page never waits. `trails::live` runs the sweep 1.5 s after a relevant core
event and publishes `trails/changed` with each addition once; the app shows
an "Added to a trail" toast whose Undo removes the member (and records the
dismissal).

A page counts as written by a chat when its `created_by` is
`agent:<harness>:<sessionId>`. The notes tools record the calling chat only
there, never in the page's linked chats, so this is how the plan and PR notes
an agent writes reach its trail. It also covers pages written before the rule.

## Trails that make themselves

Off by default. **Group by: Trail** in the sidebar's filter menu turns it on
(`trails/set_trail_grouping`, kept as the `trail_grouping` configuration
entry); any other grouping turns it off. Off, no trail is made and no chat is
read. Trails already made stay.

```mermaid
flowchart LR
  C[New chat] --> L{Shares a PR, issue<br/>or fork with others?}
  L -- one trail --> J[Joins it]
  L -- loose chats --> N[New trail]
  L -- several trails --> S[Stays loose]
  L -- nothing --> M[Small model reads it<br/>beside the open work]
  M -- a match, really quoted --> K[Second turn sees<br/>both sides in full]
  K -- same, and sure --> J
  K -- likely --> Q[Asks the person]
  K -- different --> S
  M -- no match --> S
```

**By link** (`trails::grouping`). A chat's keys are the pull requests attached
to it, the pull requests and issues its first message names, and the chat it
was forked from. Later messages do not count: the first says what a chat is
about. A first message naming more than three is a list, and gives no key. A
bare `#123` counts only when the project's own repository is known to have it,
so the frames of a backtrace do not make a list.
Chats from the last 30 days that share a key become one trail; one that shares
a key with a single open trail joins it; one that shares keys with several
joins none. Workers, internal passes, archived and incognito chats are never
touched.

**By reading** (`trails::place`). A chat no link explains is read once, by the
small model its own harness names chats with, in a turn with no tools. A chat
on a harness that cannot run such a turn is never read; links are all it gets.
The model is shown up to 8 new chats beside the project's 25 newest trails and
30 loose chats: titles, first requests, pull request titles. It proposes; the
core decides. A proposal must name something that was shown and quote both
sides in whole words that say something. One quote missing makes a sure answer
unsure; neither real drops it. A batch is carried out in one transaction, in
an order where a chat that continues another new chat follows it.

A second turn then checks each proposal. It sees only the two sides, but in
full and with their dates, and is told to look for the reason it is wrong. A
list of titles cannot show that a weekly message was pasted again, and most
wrong proposals on real chats were that. Same, and the first turn was sure:
the chat moves. Same but unsure, or unclear: the person is asked. Different:
dropped. No readable verdict: nothing moves and the chat is read again later.

At most 200 chats a day are read, and a failed read is tried three times.
Because a match can be on another harness, a chat's title, first request and
first reply may be shown to the provider of a different chat in the same
project, as something the new chat could belong to. Another project's titles
are never shown, also when a trail holds chats of both.

**Remembered.** Taking a chat off a trail, Undo on a notice, No to a question
and Ungroup (`trails/dissolve_trail`) each record that those records do not
belong together. Neither step above puts them back, nor does the sweep that
follows forks. A worker is not separated from the chat it works for.

**Announced.** A trail just made is one notice, a chat that joined is one, each
with Undo. Chats from before it was turned on are grouped without notices.

The sidebar draws the result with `trailBoard`: Needs you, Moving, Loose
chats, Quiet (nothing for three days) and Done. Every chat is listed once.

## Adding by hand

"Add" on a trail page opens one picker with a tab per kind. Note starts a new
page on the trail (made in the trail's project, then opened in Notes) or puts
an existing one on it; Chat, Pull request and Draft list what Bridge keeps;
Issue takes a link as above. `trails/list_trail_candidates` serves the lists:
newest first, at most 50, matched on the title (notes through the notes
store's own search), never a record already on this trail. A record on
another trail is listed with that trail's name and cannot be picked, since a
record sits on at most one trail. Chats are the person's own: top level, not
archived, not internal passes. Pull requests are the ones some chat attached,
because the timeline reads a PR's state from that link.

From the other side, "Add to trail…" sits in a chat's menu and in a notes
page's "…" menu. Both open the same dialog: an open trail, or a new trail made
from the record (in its project).

## Starting a chat on a trail

`trails/preview_trail_brief` lists what a new chat can start with: issues,
notes (clipped to 12 KB), PR state and failing checks, each chat's restoration
projection at a 24k-token window, and drafts. `trails/carry_trail_brief`
writes the chosen items into the new chat as `handoff.brief` forest entries
before its first message, the path the `$harness` shortcut uses. The cold
start projects them into labelled restoration context for whichever harness
runs the chat.

Restoration clips one entry to a sixth of its budget and stops once the
budget is spent, so a carry splits a long item into parts that each fit, and
budgets what restoration actually charges per entry (the text, the
`handoff.brief: ` prefix, part labels and a newline). It refuses a selection
over 90% of the target chat's budget; an admitted selection restores whole.
Every refusal happens before anything is written, and the entries, the
membership and the audit row commit in one transaction. In the app, Continue
re-reads the brief before creating the chat; if the carry still fails, the
empty chat is archived and the first message is not sent. A carry never
changes the chat's harness, model, access, worktree or scope.

## Protocol

Protocol 1.33: `trails/list_trails`, `read_trail` (`refresh` re-reads member
PRs, issues and closing references from GitHub), `create_trail`, `update_trail`, `add_trail_member`,
`remove_trail_member`, `preview_trail_brief`, `carry_trail_brief`, and the
`trails/changed` notification. Protocol 1.35 adds the `issue` member and
event kinds; a 1.35 daemon refuses 1.33 and 1.34 clients, which read trails
but cannot draw an issue. Protocol 1.37 adds `list_trail_candidates`; a 1.36
client still pairs with a 1.37 daemon. Protocol 1.145 adds
`get_trail_grouping`, `set_trail_grouping`, `answer_trail_suggestion` and
`dissolve_trail`, `suggestions` on the list and `newTrail` on an addition; a
1.144 client still pairs.

## Measuring recall

`trails::eval::live` (gated, `BRIDGE_TRAILS_EVAL=1`) checks the point of the
brief: a chat started on a trail, on a harness no earlier chat used, answers
questions whose answers live only in the trail (an 8-second undo, a 14-day
reclaim, a failing check, an unsent draft, the issue's ask). A control chat
with nothing carried must miss. `trails::eval::fixture_brief_carries_every_fact`
is its deterministic half and runs with the normal suite.

## Measuring placement

`trails::place_eval::live` (gated the same way) builds the labelled
conversations in `trails/eval_data/` as real rows and runs them through the
app's own path with a real model. `held_out.json` was written after the prompt
was settled: judge a prompt change by it, never tune on it. Most are traps:
repeated chores, two jobs in one area, a word with two meanings, an instruction
inside a request. It fails on any chat moved to the wrong place, when fewer
than 80% of the chats that belong somewhere are found, or when more than 10% of
those that belong nowhere are asked about. Its deterministic halves check that
a perfect model scores full marks and that a reckless one moves nothing.

## Not yet

Sharing a trail, a pull request no chat attached, and bulk import of a
repository's issues.
