// Paired Macs in the Keychain.
//
// The Keychain cannot list its items, so an index entry holds the host ids.
// Every write goes through one queue, so two saves in a row never race on
// the index. An entry that no longer parses is skipped and reported, never
// fatal: one bad item must not hide the other Macs.

import { parseCredential, type HostCredential } from './credential'

/** The secure store's surface, so tests can pass a fake. */
export type SecureStorage = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
  deleteItem: (key: string) => Promise<void>
}

export const INDEX_KEY = 'bridge.hosts'

export function credentialKey(hostId: string): string {
  return `bridge.host.${hostId}`
}

export class CredentialStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly storage: SecureStorage,
    private readonly onUnreadable: (hostId: string) => void = () => {}
  ) {}

  async list(): Promise<HostCredential[]> {
    await this.queue.catch(() => {})
    const ids = await this.readIndex()
    const credentials: HostCredential[] = []
    for (const hostId of ids) {
      const credential = await this.read(hostId)
      if (credential) {
        credentials.push(credential)
      }
    }
    return credentials
  }

  async get(hostId: string): Promise<HostCredential | null> {
    await this.queue.catch(() => {})
    return this.read(hostId)
  }

  /** Add or replace a Mac. The entry is written before the index names it. */
  save(credential: HostCredential): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.setItem(credentialKey(credential.hostId), JSON.stringify(credential))
      const ids = await this.readIndex()
      if (!ids.includes(credential.hostId)) {
        await this.writeIndex([...ids, credential.hostId])
      }
    })
  }

  /**
   * Forget a Mac. The entry goes first: if that fails nothing has changed and
   * the caller hears it, and a key never outlives the index that lists it.
   * Once the entry is gone the Mac is forgotten; an index write that fails
   * after that leaves only an id `list` skips, never a Mac that comes back.
   */
  remove(hostId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.storage.deleteItem(credentialKey(hostId))
      try {
        const ids = await this.readIndex()
        if (ids.includes(hostId)) {
          await this.writeIndex(ids.filter((id) => id !== hostId))
        }
      } catch {
        // Tidied on a later remove; the entry it names is already gone.
      }
    })
  }

  /** Remember the endpoint that worked, for the next dial. */
  setLastGoodEndpoint(hostId: string, endpoint: string): Promise<void> {
    return this.enqueue(async () => {
      const credential = await this.read(hostId)
      if (!credential || !credential.endpoints.includes(endpoint) || credential.lastGoodEndpoint === endpoint) {
        return
      }
      await this.storage.setItem(credentialKey(hostId), JSON.stringify({ ...credential, lastGoodEndpoint: endpoint }))
    })
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.catch(() => {}).then(task)
    this.queue = next
    return next
  }

  private async read(hostId: string): Promise<HostCredential | null> {
    const text = await this.storage.getItem(credentialKey(hostId))
    if (text === null) {
      return null
    }
    const credential = parseCredential(text)
    if (!credential || credential.hostId !== hostId) {
      this.onUnreadable(hostId)
      return null
    }
    return credential
  }

  private async readIndex(): Promise<string[]> {
    const text = await this.storage.getItem(INDEX_KEY)
    if (text === null) {
      return []
    }
    try {
      const value: unknown = JSON.parse(text)
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && /^[0-9a-f]{16}$/.test(id)) : []
    } catch {
      return []
    }
  }

  private async writeIndex(ids: string[]): Promise<void> {
    await this.storage.setItem(INDEX_KEY, JSON.stringify(ids))
  }
}
