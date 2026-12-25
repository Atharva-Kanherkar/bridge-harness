# Test contract: pick a host from the SSH config

What must hold, and the test that checks it.

- Hosts come from `Host` lines in the config's order, once each. Patterns such as `*.corp` and `!bad` are not hosts. (`names_come_from_host_lines_without_patterns`)
- `Include` works with `~/`, paths relative to `~/.ssh` and patterns. A file that includes itself does not loop. (`included_files_are_read_once_and_in_order`)
- An included file does not change which host the lines after it are about. (`an_include_does_not_change_the_block_around_it`)
- Git hosts such as github.com, and names Bridge cannot pass to `ssh`, are left out. (`git_hosts_and_names_bridge_cannot_use_are_left_out`)
- A missing config shows no list and no error. (`no_config_names_no_hosts`)
- A machine already in the list is not offered again. (`a_host_already_added_is_not_offered_again`)
- Picking a host fills in the address. It connects only after **Connect**. (`MachineMenu.test.tsx`)
- When the config cannot be read, a typed address still works. (`MachineMenu.test.tsx`)
- In the real app: pick a host and reach that machine.
