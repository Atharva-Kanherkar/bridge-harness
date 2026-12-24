# Auto runs wait for memory

## Why

Measured 2026-12-23: eight busy sandboxes leave the computer responsive as
long as memory lasts. Memory is what runs out, so that is what decides how
many Auto runs work at once.

## Must hold

1. Sandboxes on this computer together ask for at most half of its memory.
   A run that does not fit waits; it does not fail.
2. A run that asks for more than the whole share runs when nothing else does.
3. Runs start in the order they came, so a big one is not passed over forever.
4. The memory is given back when the sandbox is gone, however the run ended.
5. A cancelled run stops waiting at once and never gets a sandbox.
6. Waiting does not use up the run's time limit.
7. Sandboxes on someone else's computer do not wait.

## Tests

Unit tests for each rule, with real threads.
