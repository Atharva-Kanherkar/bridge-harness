# fix/account-signin-loop

A chat on an extra provider account whose login expired must sign that
account in, not the user's own login.

## Bug

A chat on Claude · Personal fails with "OAuth session expired". The sign-in
dialog runs `claude auth login` with no account, so the own login is
refreshed, the account stays signed out, the retry fails the same way and the
dialog opens again.

## Contract

1. A failed send or a live error on a chat bound to an account opens the
   sign-in dialog for that provider and that account.
2. The dialog starts `startProviderLogin(provider, account)` and listens on the
   account's terminal id (`claude:account:personal`).
3. The dialog names the account ("Sign in to Claude · Personal").
4. The outcome of an account sign-in never reads the health auth probe, which
   describes the own login. A clean exit with no failure text is signed in; a
   failure line is failed.
5. "Check sign-in" is not offered for an account while the CLI runs, since
   nothing can confirm an account mid-flow.
6. A chat on the own login (no account, blank, or the harness id) behaves as
   before: no account passed, health decides.
7. The usage dot's sign-in stays an own-login sign-in.
8. An account whose CLI cannot sign it in (OpenCode's pasted key, Cursor's
   API key) opens no sign-in dialog: running the CLI's login would refresh
   the own login and loop the same way. Its error stays on the chat.

## Tests

- `src/providerLogin.test.ts`: `signInTarget` maps a chat's account, and the
  own-login spellings map to no account, and non-CLI accounts get no
  target (6, 8).
- `src/components/ProviderSignInDialog.test.tsx`: account dialog starts the
  account login, shows the account label, reaches "Signed in" on exit without
  calling health, reports a failure line as failed, has no "Check sign-in"
  (2, 3, 4, 5).
