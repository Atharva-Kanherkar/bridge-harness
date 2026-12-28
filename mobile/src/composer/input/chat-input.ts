// What an open chat's composer can reach on the Mac: its commands and files,
// replies, uploads, dictation, suggestions and `!` commands, and how a send
// goes out while a turn runs. The desktop send flow, in the same order.

import {
  attachmentUris,
  deliveryNotes,
  failedTurn,
  folderName,
  formatReplyPrompt,
  parseSideChatCommand,
  queuedFollowUps,
  shellCommand,
  slashCommandsForHarness,
  withReplyEntry,
  type ActiveTurnInput,
  type AdapterDescriptor,
  type BridgeState,
  type ConversationItem,
  type ReplyTarget,
  type Session,
  type VoiceTranscriptEvent
} from '@bridge/shared'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo, useState } from 'react'
import { hostKeys } from '../../query/keys'
import type { RowActions } from '../../session/native-chat/Rows'
import type { FeedSnapshot, SessionFeed } from '../../session/session-feed'
import type { HostConnection } from '../../transport/connection/host-connection'
import { MacApi } from '../../transport/rpc/methods'
import type { ComposerExtras } from '../Composer'
import { imageData } from '../composer-state'
import type { Photo } from '../photos'
import { t } from '../../i18n'
import { pickFiles } from './files'
import { openAside } from '../../chat-actions/aside'
import { sessionFeed } from '../../session/session-feed'

export function useChatInput(input: {
  hostId: string
  connection: HostConnection
  sessionId: string
  session: Session | undefined
  state: BridgeState | undefined
  chat: FeedSnapshot
  feed: SessionFeed
  online: boolean
  turnActive: boolean
  adapters: readonly AdapterDescriptor[]
  activeTurnInput: ActiveTurnInput
  steerNote: string | undefined
  /** A side chat was made from this one: open it. */
  onAside: (sessionId: string) => void
}) {
  const { hostId, connection, sessionId, session, online, turnActive } = input
  const api = useMemo(() => new MacApi(connection), [connection])
  const [reply, setReply] = useState<ReplyTarget | null>(null)
  const [wantFiles, setWantFiles] = useState(false)

  const commands = useQuery({
    queryKey: hostKeys.slashCommands(hostId, sessionId),
    queryFn: () => api.slashCommands(sessionId),
    enabled: online
  })
  const files = useQuery({
    queryKey: hostKeys.workspaceFiles(hostId, sessionId),
    queryFn: () => api.workspaceFiles(sessionId),
    enabled: online && wantFiles,
    staleTime: 30_000
  })
  const suggestionSettings = useQuery({
    queryKey: hostKeys.suggestionSettings(hostId),
    queryFn: () => api.suggestionSettings(),
    enabled: online
  })

  const listen = useCallback(
    (onEvent: (event: VoiceTranscriptEvent) => void) =>
      connection.streams.add({ method: 'voice-transcript', onEvent: (params) => onEvent(params as VoiceTranscriptEvent) }),
    [connection]
  )
  const loadFiles = useCallback(() => setWantFiles(true), [])
  const cancelReply = useCallback(() => setReply(null), [])
  const request = useCallback((draft: string) => api.suggest(draft), [api])
  const harness = session?.harness
  const folder = folderName(session?.cwd ?? input.state?.workspaces.find((space) => space.id === session?.workspaceId)?.path)

  const extras = useMemo((): ComposerExtras => {
    const value: ComposerExtras = {
      commands: slashCommandsForHarness(commands.data ?? [], harness),
      files: { paths: files.data ?? null, problem: files.error ? t('composer.filesFailed', 'Could not list this chat’s files.') : null, load: loadFiles },
      attach: async () => {
        const picked = await pickFiles()
        return Promise.all(picked.map((file) => api.saveUpload(sessionId, file.name, file.base64)))
      },
      dictation: { api, listen, sessionId, turnActive },
      suggestion: { enabled: !!suggestionSettings.data?.settings.enabled, request },
      busyLabel: input.activeTurnInput === 'queue' ? t('composer.queue', 'Queue') : t('composer.steer', 'Steer')
    }
    if (folder !== undefined) {
      value.shellFolder = folder
    }
    if (reply) {
      value.reply = { target: reply, cancel: cancelReply }
    }
    if (input.steerNote) {
      value.busyNote = input.steerNote
    }
    return value
  }, [
    commands.data,
    harness,
    files.data,
    files.error,
    loadFiles,
    api,
    sessionId,
    listen,
    turnActive,
    suggestionSettings.data,
    request,
    input.activeTurnInput,
    folder,
    reply,
    cancelReply,
    input.steerNote
  ])

  const { feed, chat, adapters, activeTurnInput, onAside } = input
  const aside = useCallback(
    async (question: string, photos: readonly Photo[]): Promise<void> => {
      if (!session) {
        return
      }
      const images = photos.map(({ base64Data, mediaType }) => ({ base64Data, mediaType }))
      const opened = await openAside(api, session, adapters, question, images, (id, text, sent) =>
        sessionFeed(connection, id).sendFirst(text, sent)
      )
      onAside(opened)
    },
    [api, session, adapters, connection, onAside]
  )
  const send = useCallback(
    async (text: string, photos: readonly Photo[]): Promise<void> => {
      const sentReply = await sendFromChat(
        { api, sessionId, kind: session?.kind, adapters, reply, items: chat.items, feed, activeTurnInput, aside },
        text,
        photos
      )
      if (sentReply) {
        setReply((current) => (current === sentReply ? null : current))
      }
    },
    [api, sessionId, session?.kind, adapters, reply, chat.items, feed, activeTurnInput, aside]
  )

  const events = input.state?.events
  const queued = useMemo(() => queuedFollowUps(sessionId, events ?? []), [sessionId, events])
  const delivery = useMemo(() => deliveryNotes(chat.items, queued.length, turnActive), [chat.items, queued.length, turnActive])
  const deliver = useCallback(() => api.deliverQueued(sessionId), [api, sessionId])
  // As on the desktop: nothing to retry while a turn runs or a message is still on its way.
  const pending = chat.sent.some((message) => message.status === 'sending' || message.status === 'sent')
  const failed = useMemo(() => (turnActive || pending ? null : failedTurn(chat.items)), [turnActive, pending, chat.items])
  const actions = useMemo(
    (): RowActions => ({
      onReply: setReply,
      onCite: setReply,
      onStopShell: (itemId) => api.stopShell(sessionId, itemId),
      onRun: async (command) => {
        await api.runShell(sessionId, command)
      },
      failed,
      onRetry: (prompt) => retryTurn(feed, prompt, activeTurnInput)
    }),
    [api, sessionId, failed, feed, activeTurnInput]
  )

  return { extras, send, queued: queued.length, delivery, deliver, actions, answer: setReply, aside }
}

export type SendContext = {
  api: Pick<MacApi, 'runShell' | 'resolveSlash' | 'updateChatModel'>
  sessionId: string
  kind: string | undefined
  adapters: readonly AdapterDescriptor[]
  reply: ReplyTarget | null
  items: readonly ConversationItem[]
  feed: Pick<SessionFeed, 'send'>
  activeTurnInput: ActiveTurnInput
  /** Opens a side chat with this question; `/btw` and `/side` are the Mac's own commands, not the agent's. */
  aside?: (question: string, photos: readonly Photo[]) => Promise<void>
}

/** A `!` line runs and is not a turn; `/btw` and `/side` open a side chat. A `/` command may move the chat to another agent first, and never carries a reply.
 *  Resolves to the reply that went with the message, if one did. */
export async function sendFromChat(context: SendContext, text: string, photos: readonly Photo[]): Promise<ReplyTarget | null> {
  const { api, sessionId } = context
  const command = shellCommand(text)
  if (command !== null) {
    await api.runShell(sessionId, command)
    return null
  }
  const side = context.aside ? parseSideChatCommand(text) : null
  if (side && context.aside) {
    await context.aside(side.query, photos)
    return null
  }
  const slash = text.startsWith('/')
  if (slash) {
    const resolved = await api.resolveSlash(sessionId, text).catch(() => null)
    if (resolved?.switchHarness && context.kind === 'direct') {
      const adapter = context.adapters.find((item) => item.id === resolved.harness)
      await api.updateChatModel(sessionId, { harness: resolved.harness, model: adapter?.defaultModel ?? null })
    }
  }
  const reply = slash ? null : context.reply
  const body = reply ? formatReplyPrompt([withReplyEntry(reply, reply.entryId ? [] : context.items)], text) : text
  await context.feed.send(
    body,
    photos.map(({ base64Data, mediaType }) => ({ base64Data, mediaType })),
    context.activeTurnInput
  )
  return reply
}

/** A failed turn's message again, as it was stored: its words, any reply it carried, and its photos. */
export async function retryTurn(feed: Pick<SessionFeed, 'send'>, prompt: ConversationItem, activeTurnInput: ActiveTurnInput): Promise<void> {
  await feed.send(prompt.text.trim(), attachmentUris(prompt.data).map(imageData), activeTurnInput)
}
