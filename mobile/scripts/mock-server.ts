import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import QRCode from 'qrcode'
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
const mac = new MockMac({
  macName: 'Mock Mac',
  devices,
  onPaired: (deviceId, device) => {
    devices[deviceId] = device
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, JSON.stringify(devices, null, 2), { mode: 0o600 })
    process.stdout.write(`Paired ${device.name}.\n`)
  }
})

const server = await serveMockMac(mac, { host, port })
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
