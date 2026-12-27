// Share a chat outside Bridge: its whole conversation as Markdown, through the
// phone's own share sheet. The Mac's transcript export writes a file on the
// Mac, which a phone cannot read, so the phone builds the Markdown itself.

import { chatMarkdown, chatName, harnessLabel, mergeEntries, projectSessionConversation, type Session, type SessionEntry } from '@bridge/shared'
import { Share } from 'react-native'
import type { MacApi } from '../transport/rpc/methods'

const WINDOW = 1500
const PAGE = 400
/** Past this many pages the chat is shared as far back as was read. */
const MAX_PAGES = 25

/** Every stored entry of the chat, read back to its start. */
async function allEntries(api: Pick<MacApi, 'forest' | 'earlier'>, sessionId: string): Promise<{ entries: SessionEntry[]; head: string | null }> {
  const forest = await api.forest(sessionId, WINDOW)
  let entries: SessionEntry[] = [...forest.entries]
  for (let page = 0; page < MAX_PAGES && entries[0]; page += 1) {
    const earlier = await api.earlier(sessionId, entries[0].id, PAGE)
    entries = [...mergeEntries(earlier.entries, entries)]
    if (!earlier.hasMore || earlier.entries.length === 0) {
      break
    }
  }
  return { entries, head: forest.head?.activeEntryId ?? null }
}

export async function chatAsMarkdown(api: Pick<MacApi, 'forest' | 'earlier'>, session: Session): Promise<string> {
  const { entries, head } = await allEntries(api, session.id)
  return chatMarkdown(chatName(session), projectSessionConversation(entries, head), harnessLabel(session.harness))
}

export async function shareChat(api: Pick<MacApi, 'forest' | 'earlier'>, session: Session): Promise<void> {
  const message = await chatAsMarkdown(api, session)
  await Share.share({ title: chatName(session), message })
}
