// The phone's random source for every key and nonce: the system CSPRNG
// through expo-crypto. Imported first by the root layout, before anything
// can make a key; tweetnacl refuses to run without it.

import { getRandomBytes } from 'expo-crypto'
import nacl from 'tweetnacl'

const MAX_CHUNK = 1024

nacl.setPRNG((out: Uint8Array, length: number) => {
  for (let offset = 0; offset < length; offset += MAX_CHUNK) {
    out.set(getRandomBytes(Math.min(MAX_CHUNK, length - offset)), offset)
  }
})
