# Workflow import fixtures

Exports that `bridge-core/src/workflow_import/tests.rs` turns into drafts.
`cases.json` holds the connector context, each fixture's expected trigger,
grants, step count, note and instruction substrings, and the fills a person
would make where a note asks for one.

- `n8n-*.json` follow the shape n8n 1.x writes on Download and
  `n8n export:workflow` (`--all` writes the top-level array in
  `n8n-multi.json`).
- `zapier-*.json` are **synthetic**. No real Zapier export was available; they
  are built from Zapier's documented export shape (`zaps[].nodes` with `id`,
  `parent_id`, `root_id`, `type_of`, `selected_api`, `action`, `params`,
  `authentication_id`, `title`). The Schedule, Filter and Paths parameters are
  Bridge's best reading of that shape, not a recording.
- `malformed/` holds files the import must refuse, each with its reason in
  `cases.json`.

Every `CANARY` value sits in a field the import must never read or emit
(credentials, pinned data, static data, headers, bodies, code, Zapier
`authentication_id`). The tests fail if one reaches a draft or a refusal.
