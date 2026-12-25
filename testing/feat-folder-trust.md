# Ask once before a project's Claude files are left out

- F1. A new Claude chat in a project that holds `CLAUDE.md`, `CLAUDE.local.md`,
  `.mcp.json` or `.claude` settings, rules, skills, commands or agents, and that
  neither Claude Code nor the person trusted, shows one card naming the files.
- F2. **Trust folder** saves yes, **Keep skipping** saves no, closing saves
  nothing and hides the card until Bridge restarts.
- F3. A trusted folder, a folder with none of these files, the home folder and
  a chat on another agent show nothing.
- F4. An answer covers the folders inside it and its linked worktrees. The
  nearest answer wins. A folder that forges a worktree pointer gets nothing.
- F5. Until the answer is yes, no project hook, permission or MCP server loads.
- F6. After yes, the next Claude process started there loads the files. A chat
  that is already open picks them up the next time its agent starts.
- F7. Claude Code's own trust record still counts and Bridge never writes it.
- F8. The answers stay on this Mac, `settings_change` cannot set them, and
  Settings, Permissions lists them and changes one.
