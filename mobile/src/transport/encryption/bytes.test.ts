/// <reference types="node" />
import { describe, expect, it } from 'vitest'
import { fromBase64, fromBase64Url, isDisplayName, isId, toBase64, toBase64Url } from './bytes'

describe('base64', () => {
  it('round-trips every length', () => {
    for (let length = 0; length < 70; length++) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + length) & 0xff)
      expect(fromBase64(toBase64(bytes))).toEqual(bytes)
      expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes)
      expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'))
      expect(toBase64Url(bytes)).toBe(Buffer.from(bytes).toString('base64url'))
    }
  })

  it('accepts only the canonical spelling', () => {
    const key = new Uint8Array(32).fill(7)
    const text = toBase64(key)
    expect(fromBase64(text, 32)).toEqual(key)
    expect(fromBase64(text, 31)).toBeNull()
    expect(fromBase64(text.replace(/=+$/, ''))).toBeNull()
    expect(fromBase64('BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwd=')).toBeNull()
    expect(fromBase64('-w==')).toBeNull()
    expect(fromBase64Url('-_8B')).toEqual(new Uint8Array([0xfb, 0xff, 0x01]))
    expect(fromBase64Url('-_8B=')).toBeNull()
    expect(fromBase64Url('+/8B')).toBeNull()
    expect(fromBase64Url('AAF')).toBeNull()
  })
})

describe('names and ids', () => {
  it('matches the Mac’s rules', () => {
    expect(isId('dev_01-AZ', 1, 64)).toBe(true)
    expect(isId('', 1, 64)).toBe(false)
    expect(isId('a b', 1, 64)).toBe(false)
    expect(isDisplayName('Atlas’s MacBook Pro', 100)).toBe(true)
    expect(isDisplayName('  ', 100)).toBe(false)
    expect(isDisplayName('a\u0000b', 100)).toBe(false)
    expect(isDisplayName('é'.repeat(101), 100)).toBe(false)
  })
})
