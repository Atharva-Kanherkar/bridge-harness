# feat-console-create-org: Test Contract

Bridge Cloud has `POST /v1/organizations` (`cloud/src/orgs.ts` `createOrgHandler`)
but no interface calls it, so nobody can start an organization. This change adds
one to the admin console (`cloud/admin`). No server change.

## Functional Behavior

- **Nobody administers an organization yet** (the screen that said "This console is
  for organization admins"): the page is titled "Create an organization", explains
  that the creator becomes its owner, and shows a name field and a "Create
  organization" button.
  - If the person is a member or team admin of other organizations, the page also
    names them and says to ask an admin there for access, so an employee does not
    start a second company organization by mistake.
  - Opening the page sends only `GET /v1/me`, as before.
- **Already administers one or more organizations:** the header shows a "New
  organization" button that opens a dialog with the same name field.
- **Submit:** `POST /v1/organizations` with body exactly `{ "name": "<trimmed name>" }`.
  - The button is disabled while the name is blank after trimming, and while the
    request is in flight (one request per click, no double submit).
  - Names longer than 100 characters are not sent (the server's limit,
    `trimmedName` in `cloud/src/validate.ts`); the field caps input at 100.
  - On 201 the console reloads `GET /v1/me` and opens `/{new org id}/teams`, where
    the new organization appears with the person as Owner.
  - On failure the form stays open with the name kept and the error in words.
    `503 workos_unavailable` reads "Bridge Cloud cannot create organizations yet.
    Its WorkOS connection is not set up." (not the generic sign-in settings line,
    which is about an existing organization).
- Cancel in the dialog closes it and sends nothing.
- With two or more organizations the header picker keeps a fixed width, so "New
  organization" stays on the header row.

### Added during implementation: dialog layout

Found by the e2e screenshots: a dialog whose header, panel and footer sit inside a
`<form>` drew its footer outside the popup, because `DialogPanel`'s scroll area
needs a flex-column parent. This affected the existing Invite and New team dialogs
too. Every console dialog that wraps its content in a form makes the form
`flex min-h-0 flex-col`; the e2e screenshots the New organization, Invite and New
team dialogs to show the footer inside the popup.

## Unit Tests

`cloud/admin/src/Console.test.tsx`
- `offers to create an organization when this person administers none`: heading,
  field, button; only `GET /v1/me` sent.
- `names the organizations a member already belongs to`: member of Acme sees
  "Acme" in the explanation and still sees the form.
- `creates an organization and opens it`: type " Acme Labs ", submit; exactly one
  `POST /v1/organizations` with `{ name: "Acme Labs" }`; then a second `GET /v1/me`;
  path becomes `/org_new/teams`; heading "Teams".
- `keeps the name and explains a refusal`: 503 `workos_unavailable` shows the
  create-specific line, the field still holds the name, no navigation.
- `does not send a blank name`: whitespace only keeps the button disabled; no POST.
- `offers New organization to an admin`: header button opens a dialog; submit posts
  and opens the new organization; Cancel sends nothing.

`cloud/admin/src/api.test.ts`
- `createOrganization posts the name and returns the organization id`.

## Integration / Functional Tests

- Existing server tests for `POST /v1/organizations` (`cloud/test/orgs.test.ts`)
  stay green; the console relies on its 201 body `{ organization, owner }`.
- `bun run admin:typecheck`, `bun run admin:test`, `bun run admin:build` pass.

## Smoke Tests

- After deploy to staging, `https://bridge-admin-staging.agentclash.dev` serves the
  console (200) and `GET /v1/me` without a token still answers 401.

## E2E Tests

- `cloud/admin/e2e/run.mjs` (fake WorkOS + local Worker + Chromium): the member
  who administers nothing sees "Create an organization" naming Acme, with only
  `POST /v1/devices` and `GET /v1/me` sent, axe and CSP clean in both themes; in
  dark she creates "  Dee Labs  ", the request body is `{"name":"Dee Labs"}`, it
  answers 201, the console opens the new organization and People lists her. The
  owner opens New organization, creates Globex, and the picker shows Globex.

## Manual / cURL Tests

- Staging, signed in with an account that administers nothing: create "Bridge Test
  Org" from the empty state; land on Teams; People lists you as Owner; the Audit log
  shows `organization.create`.
- From that org, header "New organization" creates a second one and the picker
  switches between them.
- People > Invite a teammate's email with a team; they receive the WorkOS email.
