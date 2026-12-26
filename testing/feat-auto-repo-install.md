# Bridge picks the install commands for a sandbox run

## Why

A closed sandbox installs the repository before its network closes. Writing
the commands and the sites by hand would be setup work, so Bridge proposes
both from the repository's lockfiles, and the person edits or approves them.

## Must hold

### The proposal
1. It reads the commit the sandbox starts from, not the working tree.
2. Supported: npm, pnpm, yarn (1 and later), bun, uv, `requirements.txt`,
   cargo and Go modules. Anything else gives no command, never a guess.
3. A tool the sandbox image lacks is installed first, once, and in the version
   the repository pins when it pins one.
4. A lockfile in a subfolder is installed in that subfolder. Lockfiles of test
   data, examples and vendored code are left out.
5. The sites are those the proposed commands need and no others. GitHub is
   only there for uv, or when a lockfile downloads from it.
6. Text from the repository never becomes part of a command, except a folder
   name or a version made of plain characters.

### Remembering
7. What the person changed is proposed again for the same repository, also from
   another worktree of it. An unchanged proposal is not stored, so it follows
   the lockfiles.
8. Approving the proposal unchanged forgets an earlier change.

### Asking for it
9. `sessions/get_auto_sandbox` answers with the proposal, whether it is
   remembered, how many uncommitted files stay out, and why the sandbox cannot
   be used here if it cannot. It changes nothing.
10. It refuses for the same reasons as an approval.

## Tests

Unit tests per rule. A live test installs one small repository per package
manager in a real sandbox that reaches only the proposed sites.
