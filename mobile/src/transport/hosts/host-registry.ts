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
      if (!this.get(credential.hostId)) {
        this.attach(credential)
      }
    }
    this.emit()
  }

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

  async add(credential: HostCredential): Promise<HostEntry> {
    await this.store.save(credential)
    this.get(credential.hostId)?.connection.stop()
    this.hosts = this.hosts.filter((host) => host.hostId !== credential.hostId)
    const entry = this.attach(credential)
    this.emit()
    return entry
  }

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
