# Test contract: machines over SSH

What must hold, and the test that checks it.

## The SSH connection

- A tunnel whose ssh keeps writing errors stays up: the output is read all the time. (`a_noisy_tunnel_does_not_block`)
- A line that is not UTF-8 does not hide the lines after it. (`other_encodings_do_not_end_the_output`)
- A command that closed its output but does not exit still obeys cancel. (`a_command_that_hangs_after_its_output_can_be_stopped`)
- Setup never shares a connection or a forward from the person's own SSH config. (`every_command_is_unattended_and_ends_its_options_before_the_host`)
- Cancel works while the server is accepting connections and says nothing. (`stopping_ends_a_silent_handshake`)

## Refusals and updates

- Only an older server offers an update. A newer one asks to update Bridge here, and a busy one asks to try again. (`only_an_older_server_is_offered_an_update`)
- The setup script never puts an older server over a newer one. (`scripts/test-server-setup.sh`)
- A reinstall replaces the files even when the version is the same. (`scripts/test-server-setup.sh`)
- Missing `ldd` is not an old Linux. (`scripts/test-server-setup.sh`)

## Attempts

- A cancelled attempt, a forgotten machine and a quitting app never put a machine in the window. (`machines::tests`)
- A late cancel ends only its own attempt. (`machines::tests`)

## Events

- The main window hears only the machine it shows. The meter and the menu bar hear only this computer. (`each_window_hears_its_own_machine`, `src/api.events.test.ts`)
- Leaving a machine ends its threads. (`run_daemon_client` stops its batcher when the supervisor ends)

## The window

- A damaged saved machine and an unknown active machine do not crash or reload the window. (`src/machines.test.ts`)
- The machine menu is on the loading and startup error screens. (`src/App.machines.test.tsx`)
- `~/` works for a typed folder, and a folder that does not exist leaves no project in the sidebar. (`workspaces::tests`, `src/App.machines.test.tsx`)
