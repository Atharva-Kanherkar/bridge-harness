// The models a person starred, on this phone, under the key the desktop uses.

import {
  MODEL_FAVORITES_STORAGE_KEY,
  parseModelFavorites,
  serializeModelFavorites,
  toggleModelFavorite,
  type ModelFavorite
} from '@bridge/shared'
import type { DraftStorage } from '../../drafts/draft-store'

type FavoriteStorage = Pick<DraftStorage, 'getItem' | 'setItem'>

export class FavoriteStore {
  private favorites: readonly ModelFavorite[] = []
  private loaded: Promise<void> | null = null
  private readonly listeners = new Set<() => void>()

  constructor(private readonly storage: FavoriteStorage) {}

  get = (): readonly ModelFavorite[] => this.favorites

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    this.loaded ??= this.storage
      .getItem(MODEL_FAVORITES_STORAGE_KEY)
      .then((raw) => this.set(parseModelFavorites(raw)))
      .catch(() => undefined)
    return () => {
      this.listeners.delete(listener)
    }
  }

  toggle = (favorite: ModelFavorite): Promise<void> => {
    this.set(toggleModelFavorite(this.favorites, favorite))
    return this.storage.setItem(MODEL_FAVORITES_STORAGE_KEY, serializeModelFavorites(this.favorites))
  }

  private set(next: readonly ModelFavorite[]): void {
    this.favorites = next
    for (const listener of this.listeners) {
      listener()
    }
  }
}
