# Codex first turns skip the app-mention lookup

Branch: `perf/codex-skip-mention-lookup`

Bridge's API-key contract (`CredentialBroker::instructions`) tells the agent to
send `$BRIDGE_PROXY_PASS`. In Codex that text is user input, and Codex reads a
`$name` in user input as an app or skill mention. With apps on, the default for
a ChatGPT sign-in, Codex looks the name up before it sends the model request.
That costs about 0.8 s on the first turn of every Codex chat.

## Expectations

- E1. The contract writes the variable as `${BRIDGE_PROXY_PASS}`, so a shell
  still expands it and the agent still knows the variable's name.
- E2. The contract has no `$` followed directly by a letter, digit or `_`,
  whatever keys are saved.
- E3. The pass value never appears in the contract (unchanged).
- E4. Measured through bridged on a 0 ms replay model: the cold Codex first
  output drops by about the lookup time. The warm follow-up does not get slower.

## Not covered

- Proxy error replies keep `$BRIDGE_PROXY_PASS`. They reach the agent as tool
  output, which Codex does not parse for mentions.
- What a person types: a `$NAME` they write still triggers Codex's own lookup.
