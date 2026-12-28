// Every query about a Mac lives under ['host', hostId], so forgetting the
// Mac removes all of it in one call.

export const hostKeys = {
  all: (hostId: string) => ['host', hostId] as const,
  health: (hostId: string) => ['host', hostId, 'health'] as const,
  chatSettings: (hostId: string, workspaceId: string | null) => ['host', hostId, 'chat-settings', workspaceId] as const,
  chatAgents: (hostId: string) => ['host', hostId, 'chat-agents'] as const,
  sessionSettings: (hostId: string, sessionId: string) => ['host', hostId, 'session-settings', sessionId] as const,
  chatTools: (hostId: string, target: string) => ['host', hostId, 'chat-tools', target] as const,
  contextWindows: (hostId: string, sessionId: string) => ['host', hostId, 'context-windows', sessionId] as const,
  pullRequests: (hostId: string, sessionId: string) => ['host', hostId, 'pull-requests', sessionId] as const,
  branches: (hostId: string, workspaceId: string) => ['host', hostId, 'branches', workspaceId] as const,
  slashCommands: (hostId: string, sessionId: string) => ['host', hostId, 'slash-commands', sessionId] as const,
  workspaceFiles: (hostId: string, sessionId: string) => ['host', hostId, 'workspace-files', sessionId] as const,
  suggestionSettings: (hostId: string) => ['host', hostId, 'suggestion-settings'] as const,
  chatLayout: (hostId: string) => ['host', hostId, 'chat-layout'] as const,
  trails: (hostId: string) => ['host', hostId, 'trails'] as const,
  packetAudit: (hostId: string, sessionId: string) => ['host', hostId, 'packet-audit', sessionId] as const,
  learningState: (hostId: string, workspaceId: string) => ['host', hostId, 'learning-state', workspaceId] as const
}
