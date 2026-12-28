// The branches of one conversation: each tip of the forest, with the last
// thing said on the way to it, so a person can tell them apart.

import { selectActiveBranch, type SessionEntry } from '@bridge/shared'

export type BranchTip = {
  entryId: string
  /** The last message on the branch, or empty when none is loaded. */
  said: string
  /** Who said it. */
  role: 'user' | 'assistant' | null
  createdAt: string
  /** The conversation's head is this tip. */
  current: boolean
}

const MESSAGE_KINDS: Record<string, 'user' | 'assistant'> = { 'user.message': 'user', 'assistant.message': 'assistant' }

/** Newest first. `entries` holds what is loaded of each branch; a tip with none of its path loaded says nothing. */
export function branchTips(entries: readonly SessionEntry[], leaves: readonly SessionEntry[], head: string | null): BranchTip[] {
  const held = [...entries, ...leaves.filter((leaf) => !entries.some((entry) => entry.id === leaf.id))]
  return leaves
    .map((leaf) => {
      const path = selectActiveBranch(held, leaf.id)
      const message = [...path].reverse().find((entry) => MESSAGE_KINDS[entry.kind])
      const text = message?.payload['text']
      return {
        entryId: leaf.id,
        said: typeof text === 'string' ? text.trim() : '',
        role: message ? (MESSAGE_KINDS[message.kind] ?? null) : null,
        createdAt: leaf.createdAt,
        current: leaf.id === head
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}
