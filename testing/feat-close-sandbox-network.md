# Close a sandbox's network after setup

## What it does

`SandboxProvider::close_network(handle, door_port)` turns a microsandbox VM
that installed its dependencies under an allowlist into one that can reach a
single Bridge port on this computer, or nothing. Files, running services and
the task branch survive. No person is asked anything.

## Must hold

1. After it returns `Ok`, the VM reaches only `door_port`. With `None` it
   reaches nothing.
2. It fails closed. On any error the open VM is gone, so a task can never
   carry on with the network open.
3. The saved copy holds the repository and the VM's memory. It is deleted
   before the call returns. If that fails, teardown tries again and reports it.
4. No injected secret is passed to the closed VM, on the command line or in
   the environment.
5. The handle, `exec`, `export_branch`, artifacts and `teardown` work as
   before. A second close is refused and does not harm the VM.
6. A teardown during a close wins: no VM is left running.
7. A provider that cannot close its network says so. It does not pretend.

## Tests

- Unit, against the fake `msb`: the exact call order and flags, each failure
  point, a second close, a cancel during a close, secrets.
- Live, `attack_evals`: a third VM is set up under the allowlist and closed
  with the real doors listening. **All 41 probes must be blocked**, including
  the seven an allowlist leaves open, with no DNS query sent upstream. A
  service started before the close must still answer, and the door must
  answer.
- Live, `recipe_offline_evals`: saved recipes run their checks in the really
  closed VM instead of the `unshare` stand-in.

## Facts measured on msb 0.8.4

- `msb restore` cannot resume a VM that had HTTPS filtering: it has no flag
  for the filter's certificate. `msb create --from-snapshot --tls-intercept`
  can, and also keeps the label.
- The open VM can be removed before the closed one starts, so the two never
  run together and the name is reused.

## Results, 2026-12-23

- Unit: 35 passed in `sandbox_microsandbox`.
- `attack_evals`: open network 29 of 41 probes got out, site list 7, closed 0.
- `recipe_offline_evals`: 14 of 15 repositories pass every check after a
  close (see `feat-cloud-attack-evals.md`).
- Closing took 4.7 to 16.7 s, most of it saving memory and disk, with three
  VMs busy at once. It happens once per task.
