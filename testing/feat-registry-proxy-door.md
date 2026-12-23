# The download door speaks the registries' real addresses

## Why

The first door gave package managers a Bridge address as their registry.
Measured 2026-12-23: npm, bun and uv write that address, with its one-time
pass, into the lockfile. It would land in the person's pull request and break
installs for everyone else. A repository whose lockfile already names the
real registries would also skip the door and fail.

## What it does

A closed sandbox uses Bridge as its HTTPS proxy. For the package registries
Bridge ends the TLS connection itself, with a certificate only that sandbox
trusts, checks the request, and fetches it from the registry. Any other
address is refused, as before.

## Must hold

1. Lockfiles hold only real registry addresses, for npm, pnpm, yarn, bun, uv,
   cargo and go. An existing lockfile installs.
2. Only `GET`, only package paths, no query strings, Go modules from known
   hosts only. The registry comes from the address the tunnel was opened to,
   never from the request inside it.
3. The certificate authority is made per sandbox. Its key stays on the host.
4. A sandbox without doors gets no such tunnel. Bad credentials get none.
5. Refusals are recorded for the report and never hold the pass.
6. The repository is not touched: the settings live in the VM's system files.

## Tests

- Unit: the path rules, and a real TLS client through the proxy.
- Live, `door_evals`: in a closed VM every package manager above adds a
  package, installs again from its lockfile with an empty cache, and the
  lockfile is searched for Bridge's address.
- Live, `attack_evals`: the closed VM is attacked twice, through the door and
  around it.

## Measured 2026-12-23

- msb's own HTTPS filter also opens HTTPS inside a proxy tunnel to port 443.
  It replaced the door's certificate and answered 403, so npm hung. A closed
  VM now points that filter at a port nothing uses.
- All eight package managers work. No lockfile names Bridge.
- 41 attack routes: 29 open on an open network, 7 on the allowlist, 0 closed.
