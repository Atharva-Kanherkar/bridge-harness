// Every paired Mac and its connection supervisor. The app's lifecycle
// (foreground, background, network changes) fans out from here to each one.

import type { HostCredential } from '../../host-credentials/credential'
import type { CredentialStore } from '../../host-credentials/credential-store'
import type { HostConnection } from '../connection/host-connection'

export type HostEntry = {
  hostId: string
  macName: string
  pairedAt: number
  connection: HostConnection
}

export type ConnectionFactory = (credential: HostCredential) => HostConnection

export class HostRegistry {
  private hosts: readonly HostEntry[] = []
  private readonly listeners = new Set<() => void>()
  private foreground = true
  private loaded = false
  private loading: Promise<void> | null = null

  constructor(
    private readonly store: CredentialStore,
    private readonly connect: ConnectionFactory
  ) {}

  /**
   * Read the Keychain and start a supervisor per Mac. Done once it succeeds;
   * a read that fails (the Keychain is locked until first unlock, say) is
   * tried again by the next call, and every return to the foreground makes
   * one.
   */
  load(): Promise<void> {
    if (this.loaded) {
      return Promise.resolve()
    }
    this.loading ??= this.readStore().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  private async readStore(): Promise<void> {
    const credentials = await this.store.list()
    this.loaded = true
    for (const credential of credentials) {
      // A Mac paired while the read was out is already here.
      if (!this.get(credential.hostId)) {
        this.attach(credential)
      }
    }
    this.emit()
  }

  /** The same array until something changes, for useSyncExternalStore. */
  list(): readonly HostEntry[] {
    return this.hosts
  }

  get(hostId: string): HostEntry | undefined {
    return this.hosts.find((host) => host.hostId === hostId)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** A new pairing: saved first, then connected. Pairing the same Mac again replaces it. */
  async add(credential: HostCredential): Promise<HostEntry> {
    await this.store.save(credential)
    this.get(credential.hostId)?.connection.stop()
    this.hosts = this.hosts.filter((host) => host.hostId !== credential.hostId)
    const entry = this.attach(credential)
    this.emit()
    return entry
  }

  /**
   * Forget a Mac: delete its credential, then stop its connection and drop
   * it from the list. If the Keychain refuses, the Mac stays, connected, and
   * the error reaches the caller to show.
   */
  async forget(hostId: string): Promise<void> {
    await this.store.remove(hostId)
    const entry = this.get(hostId)
    entry?.connection.stop()
    this.hosts = this.hosts.filter((host) => host.hostId !== hostId)
    this.emit()
  }

  setForeground(foreground: boolean): void {
    this.foreground = foreground
    if (foreground && !this.loaded) {
      this.load().catch(() => {})
    }
    for (const host of this.hosts) {
      host.connection.setForeground(foreground)
    }
  }

  networkChanged(): void {
    for (const host of this.hosts) {
      host.connection.networkChanged()
    }
  }

  private attach(credential: HostCredential): HostEntry {
    const connection = this.connect(credential)
    connection.setForeground(this.foreground)
    connection.start()
    const entry: HostEntry = {
      hostId: credential.hostId,
      macName: credential.macName,
      pairedAt: credential.pairedAt,
      connection
    }
    this.hosts = [...this.hosts, entry]
    return entry
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}
