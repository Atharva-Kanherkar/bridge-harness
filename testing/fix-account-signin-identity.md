# Test contract: show which sign-in each agent account holds

Branch `fix/account-signin-identity`. Plan note: "Plan: show which sign-in each agent account holds".

## The bug

Settings > Accounts lists the own login and each extra account by name and
folder only. A sign-in ends with "Personal is signed in", whichever account the
browser picked. Two rows can hold one subscription, or hold each other's, and
nothing in Bridge says so.

Seen on a live install: a chat's sign-in dialog (before the account-aware
dialog) wrote the personal account into the own login, so both rows were the
personal account; a later sign-in of `Personal` with the work account left the
two rows swapped against their names. Both times Settings reported success.

## Core

C1. `shared_capabilities::signed_in_as(config)` returns
`oauthAccount.emailAddress` from a Claude config file, trimmed.

C2. It returns nothing when the file is missing, is not JSON, has no
`oauthAccount`, or the email is empty or not a string. It never fails the
reading it is part of.

C3. The own login reads `~/.claude.json`, or `<CLAUDE_CONFIG_DIR>/.claude.json`
when the variable is set. An account reads `<its folder>/.claude.json`, also
when its folder is the own login's folder.

C4. Codex reports nothing for now.

C5. Nothing but the email leaves the file: no token, no organization id.

## Wire

W1. `SharedCapabilities.signedInAs` (own login) and
`AccountCapabilities.signedInAs` are optional strings, absent when unknown.

W2. Protocol 1.94, additive over 1.93: a 1.93 client still pairs and ignores
the field. Schemas and TypeScript regenerated.

W3. `config/adopt_shared_capability` carries the same fields.

## Settings > Accounts

U1. For Claude and Codex the panel reads `config/get_shared_capabilities` on
mount, when the account list changes, and when a sign-in ends. OpenCode and
Cursor do not call it.

U2. A row whose sign-in is known shows the email with its folder. A row whose
sign-in is unknown looks as it does today.

U3. A failed read shows no error and no email. The rows keep working.

U4. The own login row has a Sign in action for agents that sign in with their
CLI. It runs the login with no account id.

U5. After a sign-in ends cleanly the result line names the sign-in:
"Personal is signed in as a@example.com." When the email is unknown the line is
today's "Personal is signed in."

U6. When two rows hold the same email, each of them says which row it matches,
"Same sign-in as Your own login" or "Same sign-in as Personal". The comparison
ignores case.

U7. When the sign-in that just ended landed on an email another row holds, the
result line is a warning that says so and offers Sign in again and Keep it,
instead of "Done".

U8. A failed sign-in keeps today's "sign-in didn't finish" line and Try again.

U9. A sign-in that ended cleanly but could not be read back is unknown. The
row drops the email it held before, the result line is "Personal is signed
in.", and no same sign-in warning is shown for it. Other rows keep theirs.

## Not in this change

- Codex identity.
- Restoring a login that was overwritten.
- The chat sign-in dialog and the model picker.
