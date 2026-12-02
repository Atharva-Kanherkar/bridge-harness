# Test contract: coding agents install and update themselves

Branch `feat/agents-auto-update`. Locked before implementation.

## Version windows (`agent_updates`)

- E1. Claude accepts an upstream SDK release only in the pin's major.minor (`0.3.x`): `0.3.334` is accepted against pin `0.3.322`, `0.4.0` and `1.0.0` are refused.
- E2. Codex accepts any newer `0.x` release; `1.0.0` is refused.
- E3. OpenCode accepts any newer `1.x` release; `2.0.0` is refused.
- E4. A prerelease (`0.174.0-alpha.1`) and anything that is not an exact version (`latest`, `^0.3.0`, empty) is refused.
- E5. The target is the newest of the pin and the accepted upstream release; an upstream older than the pin yields the pin.

## Upstream lookup

- E6. The npm `latest` document is parsed for `version` only; a body over 1 MiB, a non-object, a missing or non-string `version` each fail without a target.
- E7. Scoped names are escaped in the URL (`@openai%2Fcodex`).

## Closure checks

- E8. A generated lockfile is accepted only when every package entry has an `integrity` and a `resolved` under `https://registry.npmjs.org/`.
- E9. Codex and OpenCode closures are refused if any package falls outside the vendor's names (`@openai/codex`, `@openai/codex-*`; `opencode-ai`, `opencode-*`).
- E10. The root package in the lockfile must be exactly the requested version.

## Staging check

- E11. A staged entrypoint that exits non-zero on `--version`, times out, or prints nothing is refused before promotion and the current copy keeps running.
- E12. For Codex and OpenCode, the printed version must contain the target version.
- E13. A refused version is not retried until its backoff expires; a newer upstream version is tried at once.

## Keeper decisions

- E14. An agent with no chats and no Bridge copy is skipped.
- E15. An agent with an explicitly configured executable is skipped.
- E16. An agent whose running copy is at or above the target is skipped.
- E17. An agent behind the target with a live session is deferred, not installed.
- E18. An agent behind the target with no live session is installed at the target and model catalogs refresh.
- E19. `BRIDGE_AGENT_UPDATES=off` starts no loop.
- E20. A lookup failure (offline) leaves everything as it is and is retried on the next tick.

## Status and bugs

- E21. `update_available` is true only when the installed version is behind the target; a copy newer than the pin never offers a downgrade.
- E22. `targetVersion` reports the version the keeper keeps the agent at; `updating` is true while it installs.
- E23. Catalog agents: an installed agent whose listed version differs is updated by the keeper without a click, after a catalog refresh.

## UI

- E24. Coding agents shows no Update button and no "managed" or "registry" wording for built-in agents.
- E25. A Bridge copy reads "Kept up to date by Bridge" with its version; while updating it shows an Updating state.
- E26. The catalog section is titled "More agents" and offers Add and Remove, never Update.
- E27. Dark and light screenshots of both sections in the PR.
