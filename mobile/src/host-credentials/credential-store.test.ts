import { describe, expect, it } from 'vitest'
import { DeviceKey } from '../transport/encryption/auth'
import { toBase64 } from '../transport/encryption/bytes'
import { x25519PublicKey } from '../transport/encryption/primitives'
import { hostIdFor, parseCredential, targetFor, type HostCredential } from './credential'
import { credentialKey, CredentialStore, INDEX_KEY, type SecureStorage } from './credential-store'

class FakeKeychain implements SecureStorage {
  readonly items = new Map<string, string>()
  writes = 0
  failNextWrite = false
  failNextDelete = false

  async getItem(key: string): Promise<string | null> {
    await Promise.resolve()
    return this.items.get(key) ?? null
  }

  async setItem(key: string, value: string): Promise<void> {
    await Promise.resolve()
    if (this.failNextWrite) {
      this.failNextWrite = false
      throw new Error('keychain locked')
    }
    this.writes++
    this.items.set(key, value)
  }

  async deleteItem(key: string): Promise<void> {
    await Promise.resolve()
    if (this.failNextDelete) {
      this.failNextDelete = false
      throw new Error('keychain locked')
    }
    this.items.delete(key)
  }
}

function credential(seedByte: number, macName = `Mac ${seedByte}`): HostCredential {
  const hostKey = x25519PublicKey(new Uint8Array(32).fill(seedByte))
  return {
    v: 1,
    hostId: hostIdFor(hostKey),
    macName,
    hostKey: toBase64(hostKey),
    deviceId: `ph_device${seedByte}`,
    deviceKeySeed: toBase64(new Uint8Array(32).fill(seedByte + 1)),
    endpoints: ['ws://10.0.0.2:4319', 'ws://studio.local:4319'],
    pairedAt: 1_700_000_000_000
  }
}

describe('credential store', () => {
  it('round-trips Macs through the Keychain and lists them in pairing order', async () => {
    const keychain = new FakeKeychain()
    const store = new CredentialStore(keychain)
    const one = credential(1)
    const two = credential(2)
    await Promise.all([store.save(one), store.save(two)])
    expect(await store.list()).toEqual([one, two])
    expect(await store.get(two.hostId)).toEqual(two)
    expect(JSON.parse(keychain.items.get(INDEX_KEY) ?? '[]')).toEqual([one.hostId, two.hostId])
  })

  it('pairing the same Mac again replaces it without a second index entry', async () => {
    const store = new CredentialStore(new FakeKeychain())
    await store.save(credential(1))
    const renamed = { ...credential(1), macName: 'Renamed', deviceId: 'ph_new' }
    await store.save(renamed)
    expect(await store.list()).toEqual([renamed])
  })

  it('skips an unreadable entry and reports it, keeping the rest', async () => {
    const keychain = new FakeKeychain()
    const unreadable: string[] = []
    const store = new CredentialStore(keychain, (hostId) => unreadable.push(hostId))
    const good = credential(1)
    const bad = credential(2)
    await store.save(good)
    await store.save(bad)
    keychain.items.set(credentialKey(bad.hostId), '{"v":1,"broken":true}')
    expect(await store.list()).toEqual([good])
    expect(unreadable).toEqual([bad.hostId])
  })

  it('refuses a credential whose host id does not match its key, or with a bad endpoint', () => {
    const good = credential(3)
    expect(parseCredential(JSON.stringify(good))).toEqual(good)
    expect(parseCredential(JSON.stringify({ ...good, hostId: '0000000000000000' }))).toBeNull()
    expect(parseCredential(JSON.stringify({ ...good, endpoints: ['http://10.0.0.2'] }))).toBeNull()
    expect(parseCredential(JSON.stringify({ ...good, lastGoodEndpoint: 'ws://elsewhere:1' }))).toBeNull()
    expect(parseCredential(JSON.stringify({ ...good, deviceKeySeed: 'short' }))).toBeNull()
    expect(parseCredential('not json')).toBeNull()
  })

  it('forgets a Mac: out of the index and the Keychain', async () => {
    const keychain = new FakeKeychain()
    const store = new CredentialStore(keychain)
    const one = credential(1)
    const two = credential(2)
    await store.save(one)
    await store.save(two)
    await store.remove(one.hostId)
    expect(await store.list()).toEqual([two])
    expect(keychain.items.has(credentialKey(one.hostId))).toBe(false)
  })

  it('a delete the Keychain refuses changes nothing, and never strands a key outside the index', async () => {
    const keychain = new FakeKeychain()
    const store = new CredentialStore(keychain)
    const one = credential(1)
    await store.save(one)
    keychain.failNextDelete = true
    await expect(store.remove(one.hostId)).rejects.toThrow('keychain locked')
    expect(await store.list()).toEqual([one])
    expect(JSON.parse(keychain.items.get(INDEX_KEY) ?? '[]')).toEqual([one.hostId])
  })

  it('once the entry is gone the Mac stays forgotten, even if the index write fails', async () => {
    const keychain = new FakeKeychain()
    const store = new CredentialStore(keychain)
    const one = credential(1)
    const two = credential(2)
    await store.save(one)
    await store.save(two)
    keychain.failNextWrite = true
    await store.remove(one.hostId)
    expect(keychain.items.has(credentialKey(one.hostId))).toBe(false)
    expect(await store.list()).toEqual([two])
  })

  it('a failed write does not wedge the queue', async () => {
    const keychain = new FakeKeychain()
    const store = new CredentialStore(keychain)
    keychain.failNextWrite = true
    await expect(store.save(credential(1))).rejects.toThrow('keychain locked')
    await store.save(credential(2))
    expect((await store.list()).map((entry) => entry.macName)).toEqual(['Mac 2'])
  })

  it('remembers the last good endpoint only when the Mac offered it', async () => {
    const store = new CredentialStore(new FakeKeychain())
    const one = credential(1)
    await store.save(one)
    await store.setLastGoodEndpoint(one.hostId, 'ws://studio.local:4319')
    await store.setLastGoodEndpoint(one.hostId, 'ws://attacker:1')
    expect((await store.get(one.hostId))?.lastGoodEndpoint).toBe('ws://studio.local:4319')
  })

  it('decodes the keys for the supervisor', () => {
    const one = credential(1)
    const target = targetFor(one)
    expect(toBase64(target.hostKey)).toBe(one.hostKey)
    expect(target.device.publicKey).toEqual(DeviceKey.fromSeed(new Uint8Array(32).fill(2)).publicKey)
  })
})
