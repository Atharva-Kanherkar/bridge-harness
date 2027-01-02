import { expect, it } from 'vitest'
import { memoryCache } from '../testing/sealed-cache'

it('gives back what was saved, under its own Mac and slot only', async () => {
  const { cache } = memoryCache()
  await cache.save('mac1', 'chat-list', { titles: ['First'] })
  expect(await cache.load('mac1', 'chat-list')).toEqual({ titles: ['First'] })
  expect(await cache.load('mac1', 'other')).toBeNull()
  expect(await cache.load('mac2', 'chat-list')).toBeNull()
})

it('writes no word of the value to disk or the Keychain', async () => {
  const { cache, files, keys } = memoryCache()
  await cache.save('mac1', 'chat-list', { title: 'Secret plans for the launch' })
  const written = [...files.values(), ...keys.values(), ...files.keys()].join('\n')
  expect(written).not.toMatch(/Secret|plans|launch|chat-list|title/)
  expect(keys.size).toBe(1)
})

it('a file moved to another slot or Mac does not open, and is deleted', async () => {
  const { cache, files, faults } = memoryCache()
  await cache.save('mac1', 'a', 'one')
  await cache.save('mac1', 'b', 'two')
  const [nameA, nameB] = [...files.keys()]
  files.set(nameB as string, files.get(nameA as string) as string)
  expect(await cache.load('mac1', 'b')).toBeNull()
  expect(files.has(nameB as string)).toBe(false)
  expect(faults).toEqual(['unreadable'])
  expect(await cache.load('mac1', 'a')).toBe('one')
})

it('a changed byte does not open', async () => {
  const { cache, files } = memoryCache()
  await cache.save('mac1', 'a', 'one')
  const [name] = [...files.keys()]
  const text = files.get(name as string) as string
  const at = text.length - 4
  files.set(name as string, text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1))
  expect(await cache.load('mac1', 'a')).toBeNull()
})

it('forgetting a Mac deletes its key and its files, and no other Mac', async () => {
  const { cache, files, keys } = memoryCache()
  await cache.save('mac1', 'a', 'one')
  await cache.saveKept('mac1', 'chat', 's1', 'x', 6)
  await cache.save('mac2', 'a', 'two')
  await cache.forgetHost('mac1')
  expect(await cache.load('mac1', 'a')).toBeNull()
  expect(await cache.load('mac2', 'a')).toBe('two')
  expect(files.size).toBe(1)
  expect([...keys.keys()]).toEqual(['bridge.cache.mac2'])
})

it('a file left behind by a forget cannot be read after the Mac pairs again', async () => {
  const { cache, files } = memoryCache()
  await cache.save('mac1', 'a', 'one')
  const left = new Map(files)
  await cache.forgetHost('mac1')
  for (const [name, text] of left) {
    files.set(name, text)
  }
  expect(await cache.load('mac1', 'a')).toBeNull()
})

it('a Keychain failure on forget rejects and keeps the files', async () => {
  const { cache, files, keychain } = memoryCache()
  await cache.save('mac1', 'a', 'one')
  keychain.deleteItem = async () => {
    throw new Error('locked')
  }
  await expect(cache.forgetHost('mac1')).rejects.toThrow('locked')
  expect(files.size).toBe(1)
  expect(await cache.load('mac1', 'a')).toBe('one')
})

it('keeps only the newest of a group, and drops the files of the rest', async () => {
  const { cache, files } = memoryCache()
  for (const id of ['s1', 's2', 's3', 's1', 's4']) {
    await cache.saveKept('mac1', 'chat', id, id, 3)
  }
  expect(await cache.loadKept('mac1', 'chat', 's2')).toBeNull()
  expect(await Promise.all(['s1', 's3', 's4'].map((id) => cache.loadKept('mac1', 'chat', id)))).toEqual(['s1', 's3', 's4'])
  // Three chats and the group's order.
  expect(files.size).toBe(4)
})

it('a save that fails is reported and does not stop the next one', async () => {
  const { cache, keychain, faults } = memoryCache()
  const setItem = keychain.setItem
  keychain.setItem = async () => {
    throw new Error('locked')
  }
  await cache.save('mac1', 'a', 'one')
  expect(faults).toEqual(['unsaved'])
  keychain.setItem = setItem
  await cache.save('mac1', 'a', 'two')
  expect(await cache.load('mac1', 'a')).toBe('two')
})

it('no change to a sealed file opens, and none throws', async () => {
  const { cache, files } = memoryCache()
  await cache.save('mac1', 'a', { words: 'one two three' })
  const [name] = [...files.keys()]
  const original = files.get(name as string) as string
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=.{}" '
  let seed = 1804
  const next = (below: number): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed % below
  }
  for (let round = 0; round < 500; round++) {
    let text = original
    for (let change = 1 + next(4); change > 0; change--) {
      const at = next(text.length + 1)
      const kind = next(3)
      const char = alphabet[next(alphabet.length)] as string
      text = kind === 0 ? text.slice(0, at) + char + text.slice(at + 1) : kind === 1 ? text.slice(0, at) + char + text.slice(at) : text.slice(0, at) + text.slice(at + 1)
    }
    if (text === original) {
      continue
    }
    files.set(name as string, text)
    expect(await cache.load('mac1', 'a')).toBeNull()
  }
})
