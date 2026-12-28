# Import redesign test contract

## Functional Behavior
Show local app marks for all seven sources, separate missing apps, rescan without committing, keep one import at a time and show progress, last result, failures, warnings and reports by source. Never read transcripts just to populate the UI.

## Unit Tests
Exercise source summaries, empty and missing sources, marks, progress and report transitions in moveToBridge, MoveToBridge and ImportHarnessSection tests.

## Integration / Functional Tests
Trace Claude Code, Codex, OpenCode, Conductor, T3 Code, Orca and Superset through discovery, normalization, storage and replay. Check deduplication, redaction, compatibility and workspace ownership. Document gaps and add regression tests for fixes.

## Smoke Tests
Run lint, build and the repository test suite before opening the PR.

## E2E Tests
Use a fresh browser with fixture data. Open source details and the last report, start a simulated import, check progress and completion. Verify desktop and narrow layouts in both themes.

## Manual / cURL Tests
Inspect icons, actions, warnings and report readability in screenshots. No public HTTP endpoint changes.
