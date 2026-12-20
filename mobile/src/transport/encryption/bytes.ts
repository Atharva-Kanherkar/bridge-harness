const STANDARD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const URL_SAFE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function encode(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0
    const b = bytes[index + 1] ?? 0
    const c = bytes[index + 2] ?? 0
    const remaining = bytes.length - index
    out += alphabet[a >> 2]
    out += alphabet[((a & 0x03) << 4) | (b >> 4)]
    if (remaining > 1) {
      out += alphabet[((b & 0x0f) << 2) | (c >> 6)]
    } else if (pad) {
      out += '='
    }
    if (remaining > 2) {
      out += alphabet[c & 0x3f]
    } else if (pad) {
      out += '='
    }
  }
  return out
}

function decode(text: string, alphabet: string, pad: boolean): Uint8Array | null {
  let body = text
  if (pad) {
    if (text.length % 4 !== 0) {
      return null
    }
    body = text.replace(/={1,2}$/, '')
  } else if (text.includes('=')) {
    return null
  }
  if (body.length % 4 === 1) {
    return null
  }
  const out = new Uint8Array(Math.floor((body.length * 3) / 4))
  let buffer = 0
  let bits = 0
  let written = 0
  for (const char of body) {
    const value = alphabet.indexOf(char)
    if (value === -1) {
      return null
    }
    buffer = ((buffer << 6) | value) & 0xffffff
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[written++] = (buffer >> bits) & 0xff
    }
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) {
    return null
  }
  return encode(out, alphabet, pad) === text ? out : null
}

export function toBase64(bytes: Uint8Array): string {
  return encode(bytes, STANDARD, true)
}

export function fromBase64(text: string, length?: number): Uint8Array | null {
  const bytes = decode(text, STANDARD, true)
  return bytes && (length === undefined || bytes.length === length) ? bytes : null
}

export function toBase64Url(bytes: Uint8Array): string {
  return encode(bytes, URL_SAFE, false)
}

export function fromBase64Url(text: string, length?: number): Uint8Array | null {
  const bytes = decode(text, URL_SAFE, false)
  return bytes && (length === undefined || bytes.length === length) ? bytes : null
}

export function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0')
  }
  return out
}

export function fromHex(text: string): Uint8Array {
  if (text.length % 2 !== 0 || !/^[0-9a-f]*$/.test(text)) {
    throw new Error('not lowercase hex')
  }
  const out = new Uint8Array(text.length / 2)
  for (let index = 0; index < out.length; index++) {
    out[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16)
  }
  return out
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export function utf8(text: string): Uint8Array {
  return encoder.encode(text)
}

export function fromUtf8(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false
  }
  let difference = 0
  for (let index = 0; index < a.length; index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0)
  }
  return difference === 0
}

export function isId(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max && /^[A-Za-z0-9_-]*$/.test(value)
}

export function isDisplayName(value: string, max: number): boolean {
  return value.trim().length > 0 && Array.from(value).length <= max && !/\p{Cc}/u.test(value)
}
