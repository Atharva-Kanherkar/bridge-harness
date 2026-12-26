// `bun run mock-server`: a stand-in Mac for running the app without one.
//
// It speaks the real phone link with a fixed development host key, prints a
// pairing link and its QR code, and keeps paired phones in .mock-mac/ so a
// restart signs the same phone straight back in. Its chats (mock-scenes.ts)
// stream, ask and answer. Enter makes a new code.
//
//   bun run mock-server [--port 4320] [--host 0.0.0.0] [--pace 60]
//
// --pace is the ms between the pieces of a streamed reply; raise it to have
// time to press Stop.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import QRCode from 'qrcode'
import { sampleChats } from './mock-scenes'
import { MockMac, type PairedDevice } from '../src/testing/mock-mac/mac'
import { serveMockMac } from '../src/testing/mock-mac/ws-server'

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback)
}

const port = Number(option('port', '4320'))
const host = option('host', '0.0.0.0')
const statePath = join(import.meta.dirname, '..', '.mock-mac', 'paired.json')

function loadDevices(): Record<string, PairedDevice> {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, PairedDevice>
  } catch {
    return {}
  }
}

/** Private LAN addresses this machine has, as the Mac's listener offers them. */
function lanAddresses(): string[] {
  const addresses: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.)/.test(entry.address)) {
        addresses.push(entry.address)
      }
    }
  }
  return addresses
}

const devices = loadDevices()
const chats = sampleChats(Number(option('pace', '60')))
const mac = new MockMac({
  macName: 'Mock Mac',
  handle: chats.handle,
  devices,
  onPaired: (deviceId, device) => {
    devices[deviceId] = device
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, JSON.stringify(devices, null, 2), { mode: 0o600 })
    process.stdout.write(`Paired ${device.name}.\n`)
  }
})

chats.attach(mac)

const server = await serveMockMac(mac, { host, port })
// The Simulator shares this machine's network, so loopback reaches it; a
// phone on the same Wi-Fi uses a LAN address.
const addresses = host === '0.0.0.0' ? [...lanAddresses(), '127.0.0.1'] : [host]
const endpoints = addresses.slice(0, 8).map((address) => `ws://${address}:${server.port}`)

async function printOffer(): Promise<void> {
  const { link } = mac.createOffer(endpoints)
  const qr = await QRCode.toString(link, { type: 'terminal', small: true })
  process.stdout.write(`\n${qr}\n${link}\n\nWorks once, for 10 minutes. Press Enter for a new code.\n`)
}

process.stdout.write(`Mock Mac listening on ${host}:${server.port} (${Object.keys(devices).length} paired)\n`)
await printOffer()
createInterface({ input: process.stdin }).on('line', () => void printOffer())
process.on('SIGINT', () => {
  void server.close().then(() => process.exit(0))
})
