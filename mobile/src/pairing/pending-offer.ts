// The offer between scanning and confirming. Held here, in memory, so its
// single-use ticket never rides in a route param, the query cache, storage
// or the log. It is gone once it expires, pairing ends, or the person leaves.

import type { PairingOffer } from './pairing-offer'

export class OfferHolder {
  private offer: PairingOffer | null = null

  hold(offer: PairingOffer): void {
    this.offer = offer
  }

  /** The held offer while it is still live at `nowMs`. */
  peek(nowMs: number): PairingOffer | null {
    if (this.offer && this.offer.expiresAt <= nowMs) {
      this.offer = null
    }
    return this.offer
  }

  drop(): void {
    this.offer = null
  }
}

export const pendingOffer = new OfferHolder()
