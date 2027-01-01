# feat/console-open-to-members: Test Contract

The cloud console opens to every member of an organization, its sidebar can
be resized, and every screen fits from a small phone to a wide monitor.

## Who sees what

- **M1.** Every organization a person belongs to opens in the console. They
  land on Overview when they run its telemetry, on My usage when it manages
  them, and on Teams otherwise. An address that names no organization opens
  the first one whose telemetry they run, then the one that manages them, then
  any.
- **M2.** Any member reads Members, Teams, Rules, Skills, Playbooks, Policy
  and Settings. They get no control that the API would refuse: no invite, role,
  removal, rename, lock or policy change. They may remove a skill they shared,
  propose a playbook, and leave.
- **M3.** A managed member also reads Sessions, Repositories, Outcomes, Budgets
  and Insights: their own by default, and the totals
  `telemetry_member_visibility` shares. Overview and Team usage appear once it
  shares totals, for they would say nothing My usage does not.
- **M4.** People, Seats, Plan decisions, Ingest keys, Sign-in and directory,
  Artifacts and Audit log stay with the people who run the organization, and
  their addresses send a member home.

## What the API answers a member

- **A1.** No answer names another person's work. A repository, a team and an
  outcome carry totals; `people` and `members` hold only the caller, and
  `unlisted` counts the rest.
- **A2.** Team usage is a 404 until totals are shared, then only the caller's
  own teams, without `not_reporting` or seats.
- **A3.** Budgets: the caller's own, from `team_totals` those of every team
  they are in or inside of, and from `org_totals` the organization's: the ones
  their Mac shows. No channels, failures, author or split of the spend.
  `can_edit` and every `may_create` is false, and a write is a 404. A team
  admin gets the same ones, with that detail only on budgets in their scope.
- **A4.** Insights: the caller's own reports only. A team's or the
  organization's is written from figures a member may not read (who is not
  reporting, other teams, single people), with or without a name in it, so it
  stays a 404 whatever the totals setting.
- **A5.** `people` lists names, emails, roles and teams to any member. Where
  someone came from and who manages them stays with owners and admins.
- **A6.** A guest and another organization's person still get the same 404 as
  before on every telemetry, budget, outcome and insight read.
- **A7.** A new organization stores `org_totals`. One that exists keeps what it
  has, and an absent key still reads as `own`.
- **A8.** Repositories and Outcomes never count less for a team admin than for
  a member of the same teams. People stay named by scope only.

## Layout

- **L1.** The sidebar resizes from 200 to 400 px by drag, arrow keys, Home and
  End; a double click goes back to 240. The width is kept in the browser, and a
  blocked or damaged store falls back to 240.
- **L2.** Under 1024 px the sidebar is a drawer: focus moves in, the page behind
  is inert, and Escape, the backdrop, its button or a choice closes it and gives
  focus back.
- **L3.** No screen scrolls sideways as a page at 320, 390, 768, 1024, 1440 or
  1920 px, for an owner, a team admin, a managed member and a guest.
- **L4.** A table wider than the page scrolls in its own frame: the first column
  stays, a fade marks the edge with more, and the keyboard can scroll it.
- **L5.** Filters, metric switches and tabs are whole or wrap on a phone; none is
  cut with no sign of more.
