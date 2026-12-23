# Test contract: lists of color themes

A place to browse themes other people made and add one. The server half comes
first, the screen after it. The numbers are the acceptance criteria.

## What it does

- There is one **public** list, and one for each **team and organization**.
- Anybody with an account adds a theme to the public list, and it is up at
  once. No person approves it. Reading it needs no account.
- Any member submits to a team's or organization's list. An admin of that list
  approves the version they looked at. An organization's admin decides for its
  teams too. An admin's own theme is up at once, on record as approved.
- Bridge Cloud checks every version with the app's own checker before it is
  kept: a valid file up to 64 KB, colors that are colors, a license Bridge may
  pass on or the author's word that it is theirs, no copy of a listed theme.
- A listing never points at a page. A page shows its newest version; a list
  shows only the version that was checked, named by its SHA-256.
- A new version waits while the old one stays up.
- An organization that turns public links off takes its members' themes off the
  public list, and gets them back when it turns them on.
- Being on a list puts a theme on nobody's Bridge.

## Criteria

Server tests are in `cloud/test/theme-lists.test.ts`, those of the core in
`cloud_sync/tests/theme_lists.rs`, and those of the screens in
`src/components/themes/ListedThemes.test.tsx`.

| | What must hold | Where it is checked |
|---|---|---|
| H1 | After any of 10,000 random sequences of requests, a list holds the allowed version and nothing else; every list and reader pair; 0 decisions taken from somebody who may not | "after any sequence of requests" (`VITE_THEME_SEQUENCES=10000` for the full run); "over 10,000 steps" for the triggers alone; "lets in who the table says"; "reads a stored policy as the rest of the cloud does" |
| H2 | From removal to gone: at most 30 s, 20 of 20 | on staging, by hand; nothing caches a list |
| H3 | A page of 24 reads at most 72 rows, and at most 1.1 times as many with 10,000 themes as with 100, in every order, for searches and 20 pages deep | "H3" |
| H4 | 1,000 list requests with 10,000 themes: p95 at most 300 ms, 0 errors | on staging, by hand |
| H5 | Every theme there at the start appears once, in every order, while 100 are added and a day passes | "H5"; "a page marker older than the counts" |
| H6 | Each person counts once; no answer names anybody | "H6" |
| H7 | Wrong license or no source refused; the same colors refused, also at the same moment; five a day, exactly, with 50 at once | the three "H7" tests |
| H8 | One record for each approve, reject, remove and restore | "H8", and the decisions in the team and report tests |
| H9 | Publish, approve, find and add with only the app, 10 of 10 | on staging, by hand, with the screen |
| H10 | What is saved has the hash that was listed, 1,000 of 1,000 while authors change their themes | `a_thousand_themes_are_handed_on_as_listed_or_not_at_all`; the server's half: "shows what anyone with an account publishes" |

## Decisions that protect people, each with its own test

- Nothing goes on a list without passing the checker.
- An approval is for one hash. A version changed since is refused.
- A removed theme cannot come back as a new listing.
- Who reported a theme, and who added it, is told to nobody.
- A team's list looks like a missing one to everybody outside it.
- The public list is asked for without a token or a device id.
- A listed theme the core's checker refuses is not drawn and not added.
- Publishing sends no id, no pack name and nothing about other themes.
