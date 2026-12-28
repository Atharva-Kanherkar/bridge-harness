// Every query about a Mac lives under ['host', hostId], so forgetting the
// Mac removes all of it in one call.

export const hostKeys = {
  all: (hostId: string) => ['host', hostId] as const,
  health: (hostId: string) => ['host', hostId, 'health'] as const,
  chatSettings: (hostId: string, workspaceId: string | null) => ['host', hostId, 'chat-settings', workspaceId] as const
}
