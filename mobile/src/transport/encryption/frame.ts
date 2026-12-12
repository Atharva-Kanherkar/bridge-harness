// Sealed frames, one binary WebSocket message each (docs/phone-link.md):
//
//   frame     = nonce(24) || tag(16) || ciphertext
//   nonce     = "BPL2" || direction(1) || kind(1) || zero(10) || counter(u64 BE)
//   plaintext = version(1)=2 || kind(1) || counter(u64 BE) || session id(32) || payload
//
// Each direction has its own key and counts from zero. The receiver takes
// only the next counter, so a replayed, dropped, reordered or reflected frame
// fails, and any failure poisons the opener: the connection must close.

import { constantTimeEqual } from './bytes'
import { secretboxOpen, secretboxSeal } from './primitives'

export type Direction = 'phone-to-mac' | 'mac-to-phone'
export type PayloadKind = 'text' | 'binary'

const MAGIC = [0x42, 0x50, 0x4c, 0x32] // "BPL2"
const NONCE_LENGTH = 24
const TAG_LENGTH = 16
const FRAME_VERSION = 2
const HEADER_LENGTH = 1 + 1 + 8 + 32
export const MIN_FRAME_LENGTH = NONCE_LENGTH + TAG_LENGTH + HEADER_LENGTH

// Counters are JavaScript numbers. The Mac allows the full u64 range; a
// phone that reaches 2^53 frames in one connection stops instead of
// rounding.
const LAST_COUNTER = Number.MAX_SAFE_INTEGER

const DIRECTION_BYTE: Record<Direction, number> = { 'phone-to-mac': 1, 'mac-to-phone': 2 }
const KIND_BYTE: Record<PayloadKind, number> = { text: 1, binary: 2 }

export type FrameErrorCode =
  | 'too_short'
  | 'bad_header'
  | 'wrong_direction'
  | 'counter'
  | 'authentication'
  | 'wrong_session'
  | 'exhausted'
  | 'poisoned'

export class FrameError extends Error {
  constructor(readonly code: FrameErrorCode) {
    super(`phone link frame refused: ${code}`)
    this.name = 'FrameError'
  }
}

function writeCounter(target: Uint8Array, offset: number, counter: number): void {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength)
  view.setUint32(offset, Math.floor(counter / 0x1_0000_0000), false)
  view.setUint32(offset + 4, counter >>> 0, false)
}

function readCounter(source: Uint8Array, offset: number): number {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength)
  const high = view.getUint32(offset, false)
  const low = view.getUint32(offset + 4, false)
  // Above 2^53 cannot be the next counter on this side; report it as such.
  return high >= 0x20_0000 ? Number.POSITIVE_INFINITY : high * 0x1_0000_0000 + low
}

function nonceFor(direction: Direction, kind: PayloadKind, counter: number): Uint8Array {
  const nonce = new Uint8Array(NONCE_LENGTH)
  nonce.set(MAGIC, 0)
  nonce[4] = DIRECTION_BYTE[direction]
  nonce[5] = KIND_BYTE[kind]
  writeCounter(nonce, 16, counter)
  return nonce
}

export class FrameSealer {
  private next = 0

  constructor(
    private readonly key: Uint8Array,
    private readonly sessionId: Uint8Array,
    private readonly direction: Direction
  ) {}

  seal(kind: PayloadKind, payload: Uint8Array): Uint8Array {
    if (this.next >= LAST_COUNTER) {
      throw new FrameError('exhausted')
    }
    const counter = this.next
    const nonce = nonceFor(this.direction, kind, counter)
    const plaintext = new Uint8Array(HEADER_LENGTH + payload.length)
    plaintext[0] = FRAME_VERSION
    plaintext[1] = KIND_BYTE[kind]
    writeCounter(plaintext, 2, counter)
    plaintext.set(this.sessionId, 10)
    plaintext.set(payload, HEADER_LENGTH)
    const box = secretboxSeal(plaintext, nonce, this.key)
    const frame = new Uint8Array(NONCE_LENGTH + box.length)
    frame.set(nonce, 0)
    frame.set(box, NONCE_LENGTH)
    this.next += 1
    return frame
  }

  get sent(): number {
    return this.next
  }
}

export type OpenedFrame = { kind: PayloadKind; payload: Uint8Array }

export class FrameOpener {
  private next = 0
  private poisoned = false

  constructor(
    private readonly key: Uint8Array,
    private readonly sessionId: Uint8Array,
    private readonly direction: Direction
  ) {}

  open(frame: Uint8Array): OpenedFrame {
    if (this.poisoned) {
      throw new FrameError('poisoned')
    }
    try {
      return this.openNext(frame)
    } catch (error) {
      this.poisoned = true
      throw error
    }
  }

  private openNext(frame: Uint8Array): OpenedFrame {
    if (frame.length < MIN_FRAME_LENGTH) {
      throw new FrameError('too_short')
    }
    const nonce = frame.subarray(0, NONCE_LENGTH)
    for (let index = 0; index < 4; index++) {
      if (nonce[index] !== MAGIC[index]) {
        throw new FrameError('bad_header')
      }
    }
    for (let index = 6; index < 16; index++) {
      if (nonce[index] !== 0) {
        throw new FrameError('bad_header')
      }
    }
    if (nonce[4] !== DIRECTION_BYTE[this.direction]) {
      throw new FrameError('wrong_direction')
    }
    const kind: PayloadKind | null = nonce[5] === 1 ? 'text' : nonce[5] === 2 ? 'binary' : null
    if (!kind) {
      throw new FrameError('bad_header')
    }
    const counter = readCounter(nonce, 16)
    if (counter !== this.next) {
      throw new FrameError('counter')
    }
    const plaintext = secretboxOpen(frame.subarray(NONCE_LENGTH), nonce, this.key)
    if (!plaintext) {
      throw new FrameError('authentication')
    }
    if (
      plaintext[0] !== FRAME_VERSION ||
      plaintext[1] !== KIND_BYTE[kind] ||
      readCounter(plaintext, 2) !== counter
    ) {
      throw new FrameError('bad_header')
    }
    if (!constantTimeEqual(plaintext.subarray(10, HEADER_LENGTH), this.sessionId)) {
      throw new FrameError('wrong_session')
    }
    this.next += 1
    return { kind, payload: plaintext.slice(HEADER_LENGTH) }
  }

  get received(): number {
    return this.next
  }
}
