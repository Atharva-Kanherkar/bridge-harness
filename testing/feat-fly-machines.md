# Test contract: machines on Fly.io

What must hold, and the test that checks it.

## Creating

- The app is written to the list before anything is made, so nothing that costs money is ever unknown to Bridge. (`a_machine_is_made_in_order_and_kept`)
- A failure or a cancel deletes what was made and leaves nothing in the list. (`a_failure_deletes_what_was_made`, `a_cancel_deletes_what_was_made`)
- When that delete fails too, the machine stays in the list and the message says so. (`what_could_not_be_deleted_stays_in_the_list`)
- SSH trusts only the host key read through Fly's API, and only Bridge's own key opens the machine. (`the_ssh_config_trusts_one_key_and_nothing_else`)

## Using

- A stopped machine is started before connecting. (`a_stopped_machine_is_woken`)
- Stopping the machine in the window shows this computer again. (`stopping_the_machine_in_the_window_leaves_it`)
- Delete removes the app with its disk, then the list entry. An app that is already gone counts as deleted. (`deleting_ends_in_an_empty_list`)
- A machine of another Fly organization is not taken for a deleted one. (`another_organization_is_not_a_deleted_machine`)
- **Forget** is not offered for a Fly.io machine: it would keep costing money. (`a_fly_machine_is_deleted_not_forgotten`, `MachineMenu.test.tsx`)

## The token

- It is kept in the Keychain, never in `machines.json` or an error message. (`the_token_stays_out_of_files_and_messages`)
- Only the app itself can read it back: `bridged`'s Keychain helper refuses its service. (`keychain_read_helper` test in `bridged`)

## In the real app, on Fly.io

- Create, connect, stop, open again, delete. Installed tools and files survive the stop.
- After the delete, Fly lists neither the app nor its disk.
