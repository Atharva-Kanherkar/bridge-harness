// The words for a connection state, a pairing failure and a bad code.

import { t } from '../i18n'
import type { OfferError } from '../pairing/pairing-offer'
import type { PairError } from '../pairing/pair'
import type { BlockReason, ConnectionState } from '../transport/connection/host-connection'
import { LINK_VERSION } from '../transport/encryption/constants'

export type Tone = 'muted' | 'success' | 'warning' | 'destructive'

export function blockText(reason: BlockReason): string {
  switch (reason) {
    case 'revoked':
      return t('status.revoked', 'This Mac removed this iPhone. Pair again to reconnect.')
    case 'unknown_device':
      return t('status.unknownDevice', 'This Mac no longer knows this iPhone. Pair again to reconnect.')
    case 'mac_key_changed':
      return t('status.macKeyChanged', 'Phone pairing was reset on this Mac. Pair again to reconnect.')
    case 'update_mac':
      return t('status.updateMac', 'Update Bridge on your Mac to connect.')
    case 'update_phone':
      return t('status.updatePhone', 'Update Bridge on this iPhone to connect.')
  }
}

export function describeConnection(state: ConnectionState, now: number): { text: string; tone: Tone } {
  switch (state.status) {
    case 'idle':
    case 'connecting':
      return { text: t('status.connecting', 'Connecting'), tone: 'muted' }
    case 'online':
      return { text: t('status.online', 'Connected'), tone: 'success' }
    case 'paused':
      return { text: t('status.paused', 'Paused in the background'), tone: 'muted' }
    case 'stopped':
      return { text: t('status.stopped', 'Forgotten'), tone: 'muted' }
    case 'blocked':
      return { text: blockText(state.reason), tone: 'destructive' }
    case 'waiting': {
      const seconds = Math.max(1, Math.ceil((state.retryAt - now) / 1000))
      if (state.reason === 'throttled') {
        return { text: t('status.throttled', 'Too many tries. Waiting {{seconds}} s', { seconds }), tone: 'warning' }
      }
      if (state.reason === 'dropped' || state.reason === 'watchdog') {
        return { text: t('status.dropped', 'Connection lost. Retrying in {{seconds}} s', { seconds }), tone: 'warning' }
      }
      return { text: t('status.unreachable', 'Can’t reach this Mac. Retrying in {{seconds}} s', { seconds }), tone: 'warning' }
    }
  }
}

export function pairErrorText(error: PairError): string {
  switch (error.code) {
    case 'expired':
      return t('pair.error.expired', 'This code expired. On your Mac, choose Pair iPhone for a new one.')
    case 'unreachable':
      return t(
        'pair.error.unreachable',
        'Can’t reach your Mac. Check that both are on the same network, that Control from your iPhone is on in Bridge on the Mac, and that the Mac’s firewall allows Bridge. On this iPhone, Settings > Bridge > Local Network must be on.'
      )
    case 'mac_key_changed':
      return t('pair.error.macKeyChanged', 'This code’s addresses reach a different Mac. Make a new code on your Mac.')
    case 'update':
      return error.side === 'mac'
        ? t('status.updateMac', 'Update Bridge on your Mac to connect.')
        : t('status.updatePhone', 'Update Bridge on this iPhone to connect.')
    case 'refused':
      switch (error.reason) {
        case 'ticket_used':
          return t('pair.error.used', 'This code was already used. Make a new one on your Mac.')
        case 'ticket_expired':
          return t('pair.error.expired', 'This code expired. On your Mac, choose Pair iPhone for a new one.')
        case 'throttled':
          return t('pair.error.throttled', 'Too many tries. Wait a minute, then try again.')
        case 'incompatible':
          return t('status.updatePhone', 'Update Bridge on this iPhone to connect.')
        default:
          return t('pair.error.refused', 'Your Mac didn’t accept this code. Make a new one on your Mac.')
      }
  }
}

export function offerErrorText(error: OfferError): string {
  switch (error.code) {
    case 'too_large':
    case 'not_an_offer':
      return t('offer.error.notAnOffer', 'That isn’t a Bridge pairing code.')
    case 'unsupported_version':
      return error.version < LINK_VERSION
        ? t('offer.error.olderMac', 'This code is from an older Bridge. Update Bridge on your Mac, then pair again.')
        : t('offer.error.newerMac', 'This code needs a newer Bridge for iPhone. Update this app.')
    case 'expired':
      return t('pair.error.expired', 'This code expired. On your Mac, choose Pair iPhone for a new one.')
    case 'too_far_ahead':
      return t('offer.error.clock', 'This code’s time is off. Check the clock on your Mac and this iPhone.')
    case 'invalid':
      return t('offer.error.invalid', 'This code is damaged. Make a new one on your Mac.')
  }
}
