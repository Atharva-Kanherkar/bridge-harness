// The actions on one chat, from a hold on its row or the open chat's menu:
// pin, rename, share, trail, learn, archive, and in the chat its search,
// branches, learning router and End session. One hook, so both places offer
// the same actions in the same words.

import { chatName, friendlyError, type Session } from '@bridge/shared'
import type { LucideIcon } from 'lucide-react-native'
import {
  Archive,
  GitBranch,
  HatGlasses,
  Layers3,
  PenLine,
  Pin,
  PinOff,
  Search,
  Settings2,
  Share as ShareIcon,
  Spline,
  Square
} from '../icons'
import { useCallback, useMemo, useState, type ReactElement } from 'react'
import { Alert } from 'react-native'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { ActionMenu, type MenuAction } from '../session/native-chat/ActionMenu'
import type { HostConnection } from '../transport/connection/host-connection'
import { MacApi } from '../transport/rpc/methods'
import { LearnSheet } from './LearnSheet'
import { chatActions, type ChatAction } from './menu'
import { RenameSheet } from './RenameSheet'
import { RouterSheet } from './RouterSheet'
import { shareChat } from './share'
import { TrailSheet } from './TrailSheet'

type Open = { session: Session; sheet: 'menu' | 'rename' | 'trail' | 'learn' | 'router' }

export type InChat = {
  branches: number
  onSearch: () => void
  onBranches: () => void
  /** The chat was archived or erased: leave it. */
  onGone: () => void
}

const LOOK: Record<ChatAction, { icon: LucideIcon; label: () => string; destructive?: true }> = {
  search: { icon: Search, label: () => t('chatMenu.search', 'Search this chat') },
  branches: { icon: GitBranch, label: () => t('chatMenu.branches', 'Branches') },
  pin: { icon: Pin, label: () => t('chatMenu.pin', 'Pin chat') },
  unpin: { icon: PinOff, label: () => t('chatMenu.unpin', 'Unpin chat') },
  rename: { icon: PenLine, label: () => t('chatMenu.rename', 'Rename chat') },
  share: { icon: ShareIcon, label: () => t('chatMenu.share', 'Share chat') },
  trail: { icon: Spline, label: () => t('chatMenu.trail', 'Add to trail…') },
  learn: { icon: Layers3, label: () => t('chatMenu.learn', 'Learn from this chat') },
  router: { icon: Settings2, label: () => t('chatMenu.router', 'Learning router') },
  end: { icon: Square, label: () => t('chatMenu.end', 'End session'), destructive: true },
  archive: { icon: Archive, label: () => t('chatMenu.archive', 'Archive') },
  erase: { icon: HatGlasses, label: () => t('chatMenu.erase', 'End and erase'), destructive: true }
}

const fail = (fallback: string) => (error: unknown) => Alert.alert(failureText(error, fallback))

export function useChatMenu(input: {
  hostId: string
  connection: HostConnection
  online: boolean
  pins: { pinned: readonly string[]; toggle: (chatId: string) => Promise<void> }
  inChat?: InChat
}): { open: (session: Session) => void; element: ReactElement | null; archive: (session: Session) => void } {
  const { hostId, connection, online, pins, inChat } = input
  const api = useMemo(() => new MacApi(connection), [connection])
  const [open, setOpen] = useState<Open | null>(null)
  const close = useCallback(() => setOpen(null), [])

  // The desktop's confirm and its notice afterwards, in the same words.
  const archive = (session: Session): void => {
    const name = session.title?.trim() || session.label || t('chatMenu.thisChat', 'this chat')
    const erase = session.incognito === true
    const put = (): void => {
      api.archiveChat(session.id).then((result) => {
        inChat?.onGone()
        const kept = result.worktreeDetail ? friendlyError(result.worktreeDetail, '') : ''
        Alert.alert(
          erase
            ? t('chatMenu.erased', '{{name}} was erased. Bridge kept nothing of it.', { name })
            : result.worktreeDetail
              ? kept
                ? t('chatMenu.archivedKeptWhy', '{{name}} was archived. Its worktree was kept: {{why}}', { name, why: kept })
                : t('chatMenu.archivedKept', '{{name}} was archived. Its worktree was kept.', { name })
              : t('chatMenu.archivedDone', '{{name}} was archived. Its history is kept in Archived chats.', { name })
        )
      }, fail(erase ? t('chatMenu.eraseFailed', 'Couldn’t erase the chat.') : t('chatMenu.archiveFailed', 'Couldn’t archive the chat.')))
    }
    Alert.alert(
      erase
        ? t('chatMenu.eraseAsk', 'End {{name}}? Bridge erases this incognito chat and keeps nothing of it. This cannot be undone.', { name })
        : t(
            'chatMenu.archiveAsk',
            'Archive {{name}}? Any running session will stop automatically. Its history is kept, and its worktree is reclaimed if nothing is unsaved there.',
            { name }
          ),
      undefined,
      [
        { text: t('chatMenu.cancel', 'Cancel'), style: 'cancel' },
        {
          text: erase ? t('chatMenu.erase', 'End and erase') : t('chatMenu.archive', 'Archive'),
          style: erase ? 'destructive' : 'default',
          onPress: put
        }
      ]
    )
  }

  const run = (session: Session, action: ChatAction): void => {
    switch (action) {
      case 'search':
        inChat?.onSearch()
        return
      case 'branches':
        inChat?.onBranches()
        return
      case 'pin':
      case 'unpin':
        pins.toggle(session.id).catch(fail(t('chatMenu.pinFailed', 'Couldn’t change the pinned chats.')))
        return
      case 'share':
        shareChat(api, session).catch(fail(t('chatMenu.shareFailed', 'Couldn’t share the chat.')))
        return
      case 'end':
        api.stopSession(session.id).catch(fail(t('chatMenu.endFailed', 'Couldn’t end the session.')))
        return
      case 'archive':
      case 'erase':
        archive(session)
        return
      case 'rename':
      case 'trail':
      case 'learn':
      case 'router':
        setOpen({ session, sheet: action })
        return
    }
  }

  const element = (() => {
    if (!open) {
      return null
    }
    const { session } = open
    const title = chatName(session)
    switch (open.sheet) {
      case 'menu': {
        const actions: MenuAction[] = chatActions(session, {
          inChat: Boolean(inChat),
          pinned: pins.pinned.includes(session.id),
          branches: inChat?.branches ?? 0
        }).map((action) => {
          const look = LOOK[action]
          return {
            key: action,
            label: look.label(),
            icon: look.icon,
            ...(look.destructive ? { destructive: true } : {}),
            onPress: () => run(session, action)
          }
        })
        // The menu closes itself before an action runs; a sheet an action opens replaces it.
        return <ActionMenu visible actions={actions} onClose={() => setOpen((current) => (current?.sheet === 'menu' ? null : current))} />
      }
      case 'rename':
        return <RenameSheet title={title} online={online} onRename={(name) => api.renameChat(session.id, name)} onClose={close} />
      case 'trail':
        return (
          <TrailSheet hostId={hostId} api={api} chat={{ id: session.id, title, workspaceId: session.workspaceId ?? null }} online={online} onClose={close} />
        )
      case 'learn':
        return <LearnSheet api={api} chat={{ id: session.id, title }} onClose={close} />
      case 'router':
        return session.workspaceId ? (
          <RouterSheet hostId={hostId} api={api} connection={connection} workspaceId={session.workspaceId} online={online} onClose={close} />
        ) : null
    }
  })()

  const openMenu = useCallback((session: Session) => setOpen({ session, sheet: 'menu' }), [])
  return { open: openMenu, element, archive }
}
