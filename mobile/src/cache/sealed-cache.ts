// What the phone keeps of each Mac between launches, so a screen paints
// before the Mac answers: the chat list and the chats opened last.
//
// Each Mac has its own random 32-byte key in the Keychain (this device only,
// readable only while unlocked). Each slot is one NaCl secretbox file in the
// app's cache folder, which the system may empty and no backup carries. The
// sealed text names its Mac and slot, so a file moved to another name does not
// open. Forgetting a Mac deletes its key before its files: a file left behind
// can never be read. A file that does not open is deleted and read as a miss.
// Callers stop saving once a Mac's connection has stopped, which forgetting
// it does first.

import { fromBase64, fromUtf8, toBase64, toHex, utf8 } from '../transport/encryption/bytes'
import { secretboxOpen, secretboxSeal, systemRandom, type RandomBytes } from '../transport/encryption/primitives'
import type { SecureStorage } from '../host-credentials/credential-store'

export type CacheFiles = {
  read: (name: string) => Promise<string | null>
  write: (name: string, text: string) => Promise<void>
  remove: (name: string) => Promise<void>
  names: () => Promise<readonly string[]>
}

export type CacheFault = 'unreadable' | 'unsaved'

const FORMAT = 1
const KEY_BYTES = 32
const NONCE_BYTES = 24

const keyName = (hostId: string): string => `bridge.cache.${hostId}`
const hostPrefix = (hostId: string): string => `${toHex(utf8(hostId))}-`
const fileName = (hostId: string, slot: string): string => `${hostPrefix(hostId)}${toHex(utf8(slot))}.sealed`

type Sealed = { v: number; host: string; slot: string; value: unknown }

export class SealedCache {
  private readonly keys = new Map<string, Uint8Array>()
  /** One operation at a time, so a save never lands over a forget or the key it needs. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly files: CacheFiles,
    private readonly keychain: SecureStorage,
    private readonly onFault: (hostId: string, fault: CacheFault) => void = () => {},
    private readonly random: RandomBytes = systemRandom
  ) {}

  /** The value last saved in a slot, or null when there is none that opens. */
  load(hostId: string, slot: string): Promise<unknown> {
    return this.run(async () => {
      const key = await this.storedKey(hostId)
      const name = fileName(hostId, slot)
      const text = key && (await this.files.read(name))
      if (!key || !text) {
        return null
      }
      const value = open(text, key, hostId, slot)
      if (value === undefined) {
        this.onFault(hostId, 'unreadable')
        await this.files.remove(name)
        return null
      }
      return value
    }, hostId, 'unreadable', null)
  }

  save(hostId: string, slot: string, value: unknown): Promise<void> {
    return this.run(() => this.write(hostId, slot, value), hostId, 'unsaved', undefined)
  }

  /**
   * Save one of a group that keeps only its `keep` newest, such as the chats
   * opened last. The group's order is a slot of its own.
   */
  saveKept(hostId: string, group: string, id: string, value: unknown, keep: number): Promise<void> {
    return this.run(async () => {
      const order = await this.order(hostId, group)
      const next = [id, ...order.filter((one) => one !== id)]
      await this.write(hostId, `${group}/${id}`, value)
      await this.write(hostId, group, next.slice(0, keep))
      for (const dropped of next.slice(keep)) {
        await this.files.remove(fileName(hostId, `${group}/${dropped}`))
      }
    }, hostId, 'unsaved', undefined)
  }

  loadKept(hostId: string, group: string, id: string): Promise<unknown> {
    return this.load(hostId, `${group}/${id}`)
  }

  /** Delete the Mac's key, then its files. A Keychain failure rejects and keeps the files. */
  forgetHost(hostId: string): Promise<void> {
    const forget = this.queue.then(async () => {
      await this.keychain.deleteItem(keyName(hostId))
      this.keys.delete(hostId)
      const prefix = hostPrefix(hostId)
      const names = await this.files.names()
      await Promise.all(names.filter((name) => name.startsWith(prefix)).map((name) => this.files.remove(name)))
    })
    this.queue = forget.catch(() => {})
    return forget
  }

  private run<T>(operation: () => Promise<T>, hostId: string, fault: CacheFault, fallback: T): Promise<T> {
    const result = this.queue.then(operation).catch(() => {
      this.onFault(hostId, fault)
      return fallback
    })
    this.queue = result
    return result
  }

  private async order(hostId: string, group: string): Promise<string[]> {
    const key = await this.storedKey(hostId)
    const text = key && (await this.files.read(fileName(hostId, group)))
    const order = key && text ? open(text, key, hostId, group) : undefined
    return Array.isArray(order) ? order.filter((one): one is string => typeof one === 'string') : []
  }

  private async write(hostId: string, slot: string, value: unknown): Promise<void> {
    const key = await this.keyToSeal(hostId)
    const nonce = this.random(NONCE_BYTES)
    const sealed: Sealed = { v: FORMAT, host: hostId, slot, value }
    const box = secretboxSeal(utf8(JSON.stringify(sealed)), nonce, key)
    await this.files.write(fileName(hostId, slot), `${toBase64(nonce)}.${toBase64(box)}`)
  }

  private async storedKey(hostId: string): Promise<Uint8Array | null> {
    const held = this.keys.get(hostId)
    if (held) {
      return held
    }
    const stored = await this.keychain.getItem(keyName(hostId))
    const key = stored ? fromBase64(stored, KEY_BYTES) : null
    if (key) {
      this.keys.set(hostId, key)
    }
    return key
  }

  private async keyToSeal(hostId: string): Promise<Uint8Array> {
    const stored = await this.storedKey(hostId)
    if (stored) {
      return stored
    }
    const key = this.random(KEY_BYTES)
    await this.keychain.setItem(keyName(hostId), toBase64(key))
    this.keys.set(hostId, key)
    return key
  }
}

/** The value, or undefined for a file that is not this slot's or does not open. */
function open(text: string, key: Uint8Array, hostId: string, slot: string): unknown {
  const [nonceText, boxText, extra] = text.split('.')
  const nonce = nonceText === undefined ? null : fromBase64(nonceText, NONCE_BYTES)
  const box = boxText === undefined ? null : fromBase64(boxText)
  const plain = nonce && box && extra === undefined ? secretboxOpen(box, nonce, key) : null
  const json = plain && fromUtf8(plain)
  if (!json) {
    return undefined
  }
  try {
    const sealed = JSON.parse(json) as Partial<Sealed>
    return sealed.v === FORMAT && sealed.host === hostId && sealed.slot === slot ? sealed.value : undefined
  } catch {
    return undefined
  }
}
