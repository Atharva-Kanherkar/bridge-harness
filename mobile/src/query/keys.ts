export const hostKeys = {
  all: (hostId: string) => ['host', hostId] as const,
  health: (hostId: string) => ['host', hostId, 'health'] as const
}
