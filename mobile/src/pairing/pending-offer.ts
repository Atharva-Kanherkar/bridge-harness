import type { PairingOffer } from './pairing-offer'

export class OfferHolder {
  private offer: PairingOffer | null = null

  hold(offer: PairingOffer): void {
    this.offer = offer
  }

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
