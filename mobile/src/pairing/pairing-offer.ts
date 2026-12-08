// The pairing offer: what the Mac's QR code carries (docs/phone-link.md).
//
// `bridge-companion://pair?code=<base64url of the offer JSON, unpadded>`.
// The scheme is the one the iPhone app already registers. The SwiftUI app's
// links say `v=1` and carry no code: they decode to `unsupported_version` so
// the app can say to update Bridge on the Mac. The rules mirror
// src-tauri/bridge-phone-link/src/offer.rs exactly; the golden vectors check
// that they do.

import * as z from 'zod'
import {
  fromBase64,
  fromBase64Url,
  fromUtf8,
  isDisplayName,
  isId,
  toBase64Url,
  utf8
} from '../transport/encryption/bytes'
import { LINK_VERSION, MAX_HANDSHAKE_TEXT_BYTES } from '../transport/encryption/constants'

export const PAIRING_LINK_PREFIX = 'bridge-companion://pair?code='
export const OFFER_TTL_MS = 10 * 60 * 1000
export const OFFER_CLOCK_SKEW_MS = 30 * 1000

const MAX_MAC_NAME_CHARS = 100
const MAX_ENDPOINTS = 8
const MAX_ENDPOINT_CHARS = 200
const MAX_URL_CHARS = 200

export type RelayOffer = {
  url: string
  hostId: string
  invite: string
  expiresAt: number
}

export type PairingOffer = {
  v: 2
  macName: string
  endpoints: string[]
  hostKey: string
  deviceId: string
  ticket: string
  expiresAt: number
  relay?: RelayOffer
}

export type OfferError =
  | { code: 'too_large' }
  | { code: 'not_an_offer' }
  | { code: 'unsupported_version'; version: number }
  | { code: 'expired' }
  | { code: 'too_far_ahead' }
  | { code: 'invalid'; field: string }

export type OfferResult = { ok: true; offer: PairingOffer } | { ok: false; error: OfferError }

const u64 = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

const RelayShape = z.strictObject({
  url: z.string(),
  hostId: z.string(),
  invite: z.string(),
  expiresAt: u64
})

const OfferShape = z.strictObject({
  v: z.number().int().min(0).max(255),
  macName: z.string(),
  endpoints: z.array(z.string()),
  hostKey: z.string(),
  deviceId: z.string(),
  ticket: z.string(),
  expiresAt: u64,
  // The Mac reads a JSON null as absent; so does the phone.
  relay: RelayShape.nullish()
})

/** The link for a QR code, with the Mac's key order. */
export function encodePairingLink(offer: PairingOffer): string {
  const ordered = {
    v: offer.v,
    macName: offer.macName,
    endpoints: offer.endpoints,
    hostKey: offer.hostKey,
    deviceId: offer.deviceId,
    ticket: offer.ticket,
    expiresAt: offer.expiresAt,
    ...(offer.relay
      ? {
          relay: {
            url: offer.relay.url,
            hostId: offer.relay.hostId,
            invite: offer.relay.invite,
            expiresAt: offer.relay.expiresAt
          }
        }
      : {})
  }
  return PAIRING_LINK_PREFIX + toBase64Url(utf8(JSON.stringify(ordered)))
}

function fail(error: OfferError): OfferResult {
  return { ok: false, error }
}

/** Read a scanned link, a pasted link or a bare code, and check it at `nowMs`. */
export function decodePairingOffer(input: string, nowMs: number): OfferResult {
  if (utf8(input).length > MAX_HANDSHAKE_TEXT_BYTES) {
    return fail({ code: 'too_large' })
  }
  const code = codeFromInput(input.trim())
  if (typeof code !== 'string') {
    return fail(code)
  }
  const bytes = fromBase64Url(code)
  const json = bytes ? fromUtf8(bytes) : null
  let value: unknown
  try {
    value = json === null ? undefined : JSON.parse(json)
  } catch {
    value = undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail({ code: 'not_an_offer' })
  }
  // The version before the shape: a newer Mac's offer says "update", not "invalid".
  const version = (value as { v?: unknown }).v
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    return fail({ code: 'not_an_offer' })
  }
  if (version !== LINK_VERSION) {
    return fail({ code: 'unsupported_version', version })
  }
  const parsed = OfferShape.safeParse(value)
  if (!parsed.success) {
    return fail({ code: 'invalid', field: 'shape' })
  }
  const { relay, ...rest } = parsed.data
  const offer: PairingOffer = { ...rest, v: LINK_VERSION, ...(relay ? { relay } : {}) }
  const problem = validateOffer(offer, nowMs)
  return problem ? fail(problem) : { ok: true, offer }
}

/** Every field's rule, and that the offer is live at `nowMs`. */
export function validateOffer(offer: PairingOffer, nowMs: number): OfferError | null {
  if (!isDisplayName(offer.macName, MAX_MAC_NAME_CHARS)) {
    return { code: 'invalid', field: 'Mac name' }
  }
  if (
    offer.endpoints.length === 0 ||
    offer.endpoints.length > MAX_ENDPOINTS ||
    !offer.endpoints.every(isEndpoint)
  ) {
    return { code: 'invalid', field: 'endpoint' }
  }
  if (!fromBase64(offer.hostKey, 32)) {
    return { code: 'invalid', field: 'Mac key' }
  }
  if (!isId(offer.deviceId, 1, 64)) {
    return { code: 'invalid', field: 'device id' }
  }
  if (!fromBase64Url(offer.ticket, 32)) {
    return { code: 'invalid', field: 'ticket' }
  }
  const expiry = checkExpiry(offer.expiresAt, nowMs)
  if (expiry) {
    return expiry
  }
  if (offer.relay) {
    if (!isHttpsOrigin(offer.relay.url)) {
      return { code: 'invalid', field: 'relay address' }
    }
    if (!isId(offer.relay.hostId, 16, 16)) {
      return { code: 'invalid', field: 'relay host id' }
    }
    if (!fromBase64Url(offer.relay.invite, 32)) {
      return { code: 'invalid', field: 'relay invite' }
    }
    return checkExpiry(offer.relay.expiresAt, nowMs)
  }
  return null
}

/** The pinned Mac key from a validated offer. */
export function offerHostKey(offer: PairingOffer): Uint8Array | null {
  return fromBase64(offer.hostKey, 32)
}

function checkExpiry(expiresAt: number, nowMs: number): OfferError | null {
  if (expiresAt <= nowMs) {
    return { code: 'expired' }
  }
  if (expiresAt > nowMs + OFFER_TTL_MS + OFFER_CLOCK_SKEW_MS) {
    return { code: 'too_far_ahead' }
  }
  return null
}

function codeFromInput(input: string): string | OfferError {
  const scheme = 'bridge-companion://'
  if (input.slice(0, scheme.length).toLowerCase() !== scheme) {
    return input
  }
  const rest = (input.slice(scheme.length).split('#')[0] ?? '')
  const questionMark = rest.indexOf('?')
  const target = questionMark === -1 ? rest : rest.slice(0, questionMark)
  const query = questionMark === -1 ? '' : rest.slice(questionMark + 1)
  if (target.toLowerCase() !== 'pair' && target.toLowerCase() !== 'pair/') {
    return { code: 'not_an_offer' }
  }
  let code: string | undefined
  let version: number | undefined
  for (const pair of query.split('&')) {
    const equals = pair.indexOf('=')
    if (equals === -1) {
      continue
    }
    const key = pair.slice(0, equals)
    const value = pair.slice(equals + 1)
    if (key === 'code') {
      code = value
    } else if (key === 'v') {
      version = /^\+?\d+$/.test(value) ? Number(value) : undefined
    }
  }
  if (code) {
    return code
  }
  if (version !== undefined) {
    return { code: 'unsupported_version', version }
  }
  return { code: 'not_an_offer' }
}

/** `ws://host:port` or `wss://host:port`, optional trailing `/`. */
export function isEndpoint(endpoint: string): boolean {
  if (endpoint.length > MAX_ENDPOINT_CHARS) {
    return false
  }
  let authority: string
  if (endpoint.startsWith('ws://')) {
    authority = endpoint.slice(5)
  } else if (endpoint.startsWith('wss://')) {
    authority = endpoint.slice(6)
  } else {
    return false
  }
  if (authority.endsWith('/')) {
    authority = authority.slice(0, -1)
  }
  let host: string
  let port: string
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']')
    if (close === -1) {
      return false
    }
    host = authority.slice(1, close)
    const after = authority.slice(close + 1)
    if (!after.startsWith(':')) {
      return false
    }
    port = after.slice(1)
    if (!/^[0-9A-Fa-f:.]+$/.test(host)) {
      return false
    }
  } else {
    const colon = authority.lastIndexOf(':')
    if (colon === -1) {
      return false
    }
    host = authority.slice(0, colon)
    port = authority.slice(colon + 1)
    if (!/^[A-Za-z0-9.-]+$/.test(host)) {
      return false
    }
  }
  if (!/^\d{1,5}$/.test(port)) {
    return false
  }
  const number = Number(port)
  return number >= 1 && number <= 65535
}

/** `https://host[:port]` exactly as an origin prints. */
export function isHttpsOrigin(url: string): boolean {
  if (url.length > MAX_URL_CHARS || !url.startsWith('https://')) {
    return false
  }
  const authority = url.slice(8)
  const colon = authority.lastIndexOf(':')
  const host = colon === -1 ? authority : authority.slice(0, colon)
  const port = colon === -1 ? null : authority.slice(colon + 1)
  const hostOk = /^[a-z0-9.-]+$/.test(host) && !host.startsWith('.') && !host.endsWith('.')
  const portOk =
    port === null ||
    (/^[1-9]\d*$/.test(port) && Number(port) <= 65535 && Number(port) !== 443)
  return hostOk && portOk
}
