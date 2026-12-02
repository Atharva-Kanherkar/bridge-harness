# feat-account-sync-controls — Test Contract

Slice C4 of the Bridge Cloud epic (#1223), issue #1227: the screen for sync.
On Settings > Account a signed-in person sees what syncs, turns each
collection on or off, sees their devices and removes one, and deletes what
Bridge Cloud holds about them. Three wire methods are new. No Cloud API
change: the endpoints merged with C1. No organizations or teams on this page
(O1), no per-key choice of settings, no export.

## Functional Behavior

### Wire (protocol 1.72)

| Method | Params | Result |
| --- | --- | --- |
| `sync/list_sync_devices` | none | `SyncDevices` |
| `sync/revoke_sync_device` | `RevokeSyncDeviceParams { deviceId }` | `SyncDevices` |
| `sync/delete_cloud_data` | none | `SyncStatus` |

- `SyncDevices { devices: SyncDevice[] }`, `SyncDevice { id, name, platform,
  lastSeenAt?, current }`. camelCase on the wire. Params structs deny unknown
  fields, and a method with no params refuses any.
- `current` is true for the device id this install holds for the signed-in
  person. A revoked device is not listed. The current device comes first, the
  rest follow by most recent `lastSeenAt`.
- No method carries a token, an owner id or a record payload.
- When sync is unavailable (no cloud address, no account backend, signed
  out) every one of the three answers an invalid-request error that carries
  the same reason `sync/sync_status` reports. None makes a request.
- Each call goes through the engine's call path, so an expired token is
  refreshed once and a change of signed-in person stops the call.

### Devices

- `list_sync_devices` reads `GET /v1/devices`. If this install has no device
  row for the person yet, it makes one and registers it first, as a sync run
  does.
- `revoke_sync_device` refuses the current device id before any request, with
  a plain sentence. The server allows a device to revoke itself, so this
  refusal lives in `bridge_core::api`, not only in the page.
- An id that is not the person's answers the server's not-found as an error.
  Revoking an already revoked device is not an error.
- A successful revoke returns the fresh list and announces `sync/changed`.

### Delete my cloud data

- Finds the personal owner from `GET /v1/me` and calls
  `DELETE /v1/owners/:owner_id`. Team and organization owners are never
  deleted by this method.
- On success, in one local transaction for that person: every collection is
  turned off, the outbox is emptied, and the pull cursors and local-change
  watermarks are reset. Then `sync/changed` is announced and the returned
  `SyncStatus` shows every collection off.
- Nothing else local changes: settings, taste rules and their evidence are
  byte-for-byte what they were. The one exception is the person's
  `sync_device` row: opening the call creates it when this Mac has none yet,
  and asking `GET /v1/me` replaces its id when the cloud had revoked this
  device. That happens before the delete is sent, so it happens on success
  and on failure alike. A row that already exists and is not revoked is left
  as it was.
- On failure nothing else local changes: the collections, the outbox, the
  cursors and the watermarks stay as they were.
- No sync pass runs from the start of a delete to the end of its local
  cleanup, and a pass that waited reads the switches as the delete left them.
- If someone else signs in while a delete runs, the first person's cleanup
  still runs and the call returns the error "The cloud data was deleted, and
  someone else has signed in to Bridge since.", not the new person's status.
- Revoking compares the device id against the one of the session that sends
  the request.
- After a delete, turning a collection on again works: the person gets a
  personal owner, the first gather pushes every local record, and nothing is
  pulled from a stale cursor.

### Account page

- The three groups render only when the account is signed in and
  `sync/sync_status` says `available: true`. Signed out, signing in, or
  unavailable, the page is what it was before this slice.
- **Sync**: one row per collection from `sync/sync_status`, with a switch, a
  one-line description of what leaves the Mac and what does not, the last
  synced time, and a pending count when it is above zero. An error is one
  plain sentence.
  - `settings`: "Appearance and chat defaults. Provider logins and tokens
    stay on this Mac."
  - `taste_rule`: "The rules Bridge learned from your reviews. The findings
    behind them stay on this Mac."
- **Devices**: name, platform, last seen, "This Mac" on the current one and
  Remove on the others. While every collection is off, opening Settings >
  Account makes no cloud request; Devices stays behind a "Show devices" button
  until clicked or a collection is turned on.
- **Cloud data**: "Erases what Bridge Cloud holds and turns sync off. This
  Mac is unchanged." A destructive action behind a dialog, whose body says
  the person's other Macs should turn sync off first or they will upload
  their copies again. The confirm button is disabled until the person types
  `delete`. On success the page says the Mac was not changed.
- The page refetches on `sync/changed` and `account/changed`. The latest read
  wins. Switch and Remove pending states are independent.
- If the first `sync/sync_status` read fails, the Sync group shows the error
  and a Retry button. No sync skeleton flashes before `sync_status` confirms
  sync is available; Devices shows a skeleton on its first load. A busy control
  keeps its label. No string ends in an ellipsis.
- Settings search finds the groups by "sync", "devices" and "delete cloud
  data". The hits show when signed out too. There they open the Account
  page, where the person signs in, and scroll to nothing.

## Unit Tests

`cloud_sync`:

- `listing_devices_marks_this_mac_and_leaves_out_revoked_ones`
- `listing_devices_registers_this_mac_when_it_has_no_device_yet`
- `revoking_this_mac_is_refused_without_a_request`
- `revoking_another_device_returns_the_list_without_it`
- `revoking_a_device_that_is_not_mine_is_an_error`
- `deleting_cloud_data_turns_every_collection_off_and_clears_the_outbox`
- `deleting_cloud_data_leaves_local_settings_and_taste_rules_untouched`
- `a_failed_delete_leaves_the_collections_as_they_were`
- `sync_turned_on_again_after_a_delete_pushes_every_local_record`
- `the_three_methods_make_no_request_when_sync_is_unavailable`
- `an_expired_token_is_refreshed_once_for_a_device_call`
- `a_delete_racing_a_worker_pass_leaves_nothing_in_the_cloud`
- `a_pull_in_flight_during_a_delete_applies_nothing_afterwards`
- `a_person_change_mid_delete_returns_the_error_and_cleans_up_only_the_first_person`
- `revoking_after_a_person_change_checks_the_sessions_device`
- `relisting_devices_during_a_pass_after_a_revoke_makes_one_new_device`

`bridge-protocol`: `revoke_sync_device_params_deny_unknown_fields`; the
uniqueness and handshake version tests cover the new names and 1.72.

`cloud/test`: deleting a personal owner, then `GET /v1/me`, then a push
succeeds under a personal owner.

`AccountPage.test.tsx`:

- signed out shows none of the three groups
- signed in with `available: false` shows none of the three groups
- the first load is a skeleton
- a toggle calls `setSyncCollection` once and shows the answer
- a refused toggle shows the sentence and leaves the switch as it was
- a pending count shows only above zero
- the current device says "This Mac" and has no Remove
- Remove calls `revokeSyncDevice` once and the device leaves the list
- the delete button is disabled with the wrong word
- the right word calls `deleteCloudData` once, the toggles go off and the
  page says the Mac was not changed
- a failed delete leaves the toggles as they were
- `sync/changed` and `account/changed` each refetch, and a late answer to an
  older read is dropped
- drops a late toggle reply that a newer status read has outrun
- keeps an in-flight devices read when a toggle reply lands
- keeps an in-flight status read when a revoke reply lands
- closes the delete dialog and refetches when another person signs in
- settings search finds "sync", "devices" and "delete cloud data"

## Integration / Functional Tests

- `bridged/tests/daemon.rs`: signed out, each of the three methods answers an
  error with the unavailable reason; `list_sync_devices` and
  `delete_cloud_data` with params answer -32602; `revoke_sync_device` with an
  extra field or without `deviceId` answers -32602.
- Shell crate: the command signature, result shape and proxy tests pass with
  the three new commands.
- Generated artifacts match the protocol crate.

## Smoke Tests

- `bun run dev`: the Account page in mock mode shows the three groups for the
  signed-in mock account, in dark and light, and the delete dialog opens.

## Manual / cURL Tests

Against staging, with a debug build signed in on two Macs:

1. Turn on both collections on Mac A. Mac B lists two devices, A and B, with
   "This Mac" on B.
2. On B, remove A. A's next sync is refused, since the cloud also ends the
   session A last used; once A signs in to Bridge again, it registers as a
   new device.
3. On B, delete cloud data with the word typed. Both switches go off and the
   appearance and taste rules on B are unchanged.
4. Turn `settings` on again on B. The pending count drains to zero.

## Repo checks

`bun run build`, `bun run lint`, `bun run test`, and
`node scripts/clippy-ratchet.mjs`.
