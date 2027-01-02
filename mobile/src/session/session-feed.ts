// One chat, live: its stored history, the events since, and what this phone
// has sent that the Mac has not stored yet, as one list ready to draw.
//
// Stored history is the truth and the live stream is the fast path. The feed
// reads the newest entries, follows `agent-event`, and reads again when it
// may have missed something: a hole in the durable sequence, a reconnect,
// `stream-lagged`, or a turn's end. Reads are coalesced, and one that would
// bring nothing new is skipped by the Mac's digest.

import {
  answeredPending,
  appendAgentEventBatch,
  composeTranscript,
  earlierAnchor,
  groupItems,
  isLocalSlashCommand,
  isToolItem,
  mergeEntries,
  projectSessionConversation,
  readWireKind,
  reduceConversation,
  toolCallDisplay,
  userTurnWatermark,
  type AgentEvent,
  type ActiveTurnInput,
  type ApprovalDecision,
  type ConversationItem,
  type QuestionAction,
  type Rendered,
  type SessionEntry,
  type TurnImage
} from '@bridge/shared'
import { systemClock, type Clock, type TimerHandle } from '../transport/clock'
import type { HostConnection } from '../transport/connection/host-connection'
import { isMissingMethod, isRequestError } from '../transport/rpc/errors'
import { MacApi, type HistoryPage, type WorkerRuntime } from '../transport/rpc/methods'
import { branchTips, type BranchTip } from './branches'
import { Coalesced } from './coalesced'

/** Entries the first read asks for: several screens, and quick on a weak link. */
export const WINDOW_ENTRIES = 120
export const EARLIER_ENTRIES = 200
/**
 * Bytes one page of history may bring. A few pasted images or long tool
 * outputs filled 120 entries with 2 MB or more; the Mac ends a page early
 * at this size and shortens any one entry past it.
 */
export const PAGE_BYTES = 512 * 1024
/** Enough of another branch's end to find the last thing said on it. */
const TIP_ENTRIES = 40
const FLUSH_MS = 100
const RELOAD_MS = 1_000

export type SentMessage = {
  id: string
  text: string
  images: readonly string[]
  /** `sending` until the Mac answers; `unknown` when no answer came and it may have arrived. */
  status: 'sending' | 'sent' | 'unknown' | 'failed'
  error?: unknown
  after?: number
}

export type FeedSnapshot = {
  phase: 'loading' | 'ready' | 'failed'
  error: unknown
  rows: readonly Rendered[]
  /** The items the rows are drawn from, oldest first. */
  items: readonly ConversationItem[]
  /** Open approvals and questions, oldest first. */
  asks: readonly ConversationItem[]
  sent: readonly SentMessage[]
  /** Tool calls that run in the background, and the newest turn: what the
   *  work shelf reads to find work that still runs. */
  background: { items: readonly ConversationItem[]; latestTurn: number }
  /** The newest turn event seen live, and when. */
  turn: { running: boolean; at: number } | null
  /** This phone stopped the last turn, and no other has started since. */
  stopped: boolean
  earlier: { available: boolean; loading: boolean; failed: boolean }
  /** This chat as a worker: what the Mac's steer gate reads. Null for a chat no orchestrator runs. */
  worker: WorkerRuntime | null
  /** Every tip of the conversation's forest that is loaded; more than one means it has branches. */
  branches: readonly BranchTip[]
}

export type SendResult = 'sent' | 'unknown'

type Stored = { entries: readonly SessionEntry[]; leaf: string | null }

const ASK_TYPES: ReadonlySet<string> = new Set(['approval', 'permission', 'question'])

/** A notification is the Mac's event itself; anything else is not for a chat. */
function readEvent(params: unknown): AgentEvent | null {
  if (params === null || typeof params !== 'object') {
    return null
  }
  const event = params as Partial<AgentEvent>
  if (typeof event.sessionId !== 'string' || typeof event.kind !== 'string' || typeof event.sequence !== 'number') {
    return null
  }
  return { ...(event as AgentEvent), data: event.data ?? {}, providerMeta: event.providerMeta ?? {} }
}

export class SessionFeed {
  private snapshot: FeedSnapshot = {
    phase: 'loading',
    error: null,
    rows: [],
    items: [],
    asks: [],
    sent: [],
    background: { items: [], latestTurn: 0 },
    turn: null,
    stopped: false,
    earlier: { available: false, loading: false, failed: false },
    worker: null,
    branches: []
  }
  private readonly listeners = new Set<() => void>()
  private readonly api: MacApi
  private reload: Coalesced | null = null
  private worker: WorkerRuntime | null = null
  private detach: (() => void)[] = []
  private flushTimer: TimerHandle | null = null

  private stored: Stored = { entries: [], leaf: null }
  private leaves: readonly SessionEntry[] = []
  /** The end of each other branch, read once by its tip: the forest carries only the branch shown. */
  private readonly tipPaths = new Map<string, readonly SessionEntry[]>()
  private storedItems: ConversationItem[] = []
  private digest: string | null = null
  private historyDigest: string | null = null
  /** The Mac's cursor for the page before each history page, by that page's oldest entry. */
  private readonly cursors = new Map<string, string>()
  /** A Mac from before phones could read history pages: the forest carries the entries too. */
  private historyMissing = false
  private live: AgentEvent[] = []
  private queued: AgentEvent[] = []
  private lastSequence = 0
  /** Live events a read has caught up with; dropped when the next turn starts. */
  private settled = new Set<AgentEvent>()
  private turnOver = false
  /** Entries with nothing before them, whatever parent they name. */
  private readonly roots = new Set<string>()
  private nextSent = 1

  constructor(
    private readonly connection: HostConnection,
    readonly sessionId: string,
    private readonly clock: Clock = systemClock
  ) {
    this.api = new MacApi(connection)
  }

  getSnapshot = (): FeedSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    if (this.listeners.size === 1) {
      this.attach()
    }
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.stop()
      }
    }
  }

  /** Try the first read again. */
  retry(): void {
    this.forget()
    this.reload?.request(0)
  }

  /**
   * The stored entry a message is, for an action that names one, such as Fork.
   * A reply drawn from the live stream has none until its stored copy is read,
   * so a missing one reads the forest again first.
   */
  async entryOf(item: ConversationItem): Promise<string | null> {
    if (item.entryId) {
      return item.entryId
    }
    this.forget()
    await this.read()
    const same = (one: ConversationItem): boolean =>
      one.type === item.type && one.role === item.role && (item.itemId ? one.itemId === item.itemId : one.text === item.text)
    return this.snapshot.items.find((one) => one.entryId && same(one))?.entryId ?? null
  }

  /** Moves the conversation's head to `entryId`, then reads the branch it ends. Files never change. */
  async activate(entryId: string): Promise<void> {
    await this.api.activateEntry(this.sessionId, entryId)
    // A message the Mac stored belongs to the branch it was sent on, which may no longer be shown.
    this.publish({ sent: this.snapshot.sent.filter((message) => message.status !== 'sent') })
    this.forget()
    await this.read()
  }

  /** The page before the oldest entry held. One at a time. */
  async loadEarlier(): Promise<void> {
    const { earlier } = this.snapshot
    const anchor = this.anchor()
    if (earlier.loading || anchor === null) {
      return
    }
    this.publish({ earlier: { ...earlier, loading: true, failed: false } })
    let failed = false
    try {
      const page = await this.earlierPage(anchor)
      if (page.entries.length === 0) {
        this.roots.add(anchor)
      }
      this.store({ entries: mergeEntries(this.stored.entries, page.entries), leaf: this.stored.leaf })
      const next = this.anchor()
      if (!page.hasMore && next !== null) {
        this.roots.add(next)
      }
    } catch {
      failed = true
    }
    this.publish({ ...this.view(), earlier: { available: this.anchor() !== null, loading: false, failed } })
  }

  /**
   * Send a message. It shows at once. `unknown` means no answer came back, so
   * it may have arrived: it is never sent again from here. A refusal, or a
   * send that never left the phone, takes it off the list and throws.
   */
  async send(text: string, images: readonly TurnImage[], activeTurnInput?: ActiveTurnInput): Promise<SendResult> {
    const id = `sent-${this.nextSent++}`
    try {
      return await this.deliver(id, text, images, activeTurnInput)
    } catch (error) {
      this.dismiss(id)
      throw error
    }
  }

  /**
   * The first message of a chat just made. Its screen is still opening, so a
   * failure stays on the list as `failed`, for that screen to give back.
   */
  async sendFirst(text: string, images: readonly TurnImage[]): Promise<void> {
    const id = `sent-${this.nextSent++}`
    await this.deliver(id, text, images).catch((error: unknown) => this.mark(id, 'failed', error))
  }

  private async deliver(
    id: string,
    text: string,
    images: readonly TurnImage[],
    activeTurnInput?: ActiveTurnInput
  ): Promise<SendResult> {
    const liveItems = reduceConversation(this.live)
    const after = userTurnWatermark(text, this.storedItems, liveItems)
    const message: SentMessage = {
      id,
      text,
      images: images.map((image) => `data:${image.mediaType};base64,${image.base64Data}`),
      status: 'sending',
      ...(after === undefined ? {} : { after })
    }
    this.publish({ sent: [...this.snapshot.sent, message], stopped: false })
    try {
      const reply = await this.api.submit(this.sessionId, text, images, activeTurnInput)
      // The Mac answered it itself and stored no message. A Mac older than
      // `handled` says so only through the command's name.
      if (reply.handled === true || isLocalSlashCommand(text)) {
        this.dismiss(id)
      } else {
        this.mark(id, 'sent')
      }
      return 'sent'
    } catch (error) {
      if (isRequestError(error, 'timeout') || isRequestError(error, 'disconnected')) {
        this.mark(id, 'unknown')
        this.reload?.request()
        return 'unknown'
      }
      throw error
    }
  }

  /** Take a message off the list, for one that was never stored. */
  dismiss(id: string): void {
    this.publish({ sent: this.snapshot.sent.filter((message) => message.id !== id) })
  }

  async interrupt(): Promise<void> {
    await this.api.interrupt(this.sessionId)
    this.publish({ stopped: true })
    this.reload?.request()
  }

  async resolveApproval(eventId: number, decision: ApprovalDecision, optionId?: string): Promise<void> {
    await this.api.resolveApproval(this.sessionId, eventId, decision, optionId)
    this.reload?.request(0)
  }

  async resolveQuestion(eventId: number, action: QuestionAction, answers: Record<string, string[]>): Promise<void> {
    await this.api.resolveQuestion(this.sessionId, eventId, action, answers)
    this.reload?.request(0)
  }


  private attach(): void {
    const reload = new Coalesced(() => this.read(), RELOAD_MS, this.clock)
    this.reload = reload
    const { streams } = this.connection
    this.detach = [
      streams.add({
        method: 'agent-event',
        onEvent: (params) => this.onEvent(params),
        resume: async () => {
          this.missedSome()
          reload.request(0)
        }
      }),
      streams.add({
        method: 'stream-lagged',
        onEvent: () => {
          this.missedSome()
          reload.request()
        }
      }),
      streams.add({ method: 'state-changed', onEvent: () => reload.request() })
    ]
    this.missedSome()
    if (this.connection.getState().status === 'online') {
      reload.request(0)
    }
  }

  /**
   * Events went by unheard. A half-streamed message would keep a hole in it,
   * so it waits for its stored copy; and the turn may have ended, which the
   * Mac's state will say.
   */
  private missedSome(): void {
    this.live = this.live.filter((event) => event.sequence > 0)
    this.queued = this.queued.filter((event) => event.sequence > 0)
    if (this.snapshot.phase === 'ready') {
      this.publish({ ...this.view(), turn: null })
    }
  }

  private stop(): void {
    this.reload?.stop()
    this.reload = null
    if (this.flushTimer !== null) {
      this.clock.clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    for (const detach of this.detach) {
      detach()
    }
    this.detach = []
  }

  private onEvent(params: unknown): void {
    const event = readEvent(params)
    if (!event || event.sessionId !== this.sessionId) {
      return
    }
    if (event.sequence > 0) {
      if (this.lastSequence > 0 && event.sequence > this.lastSequence + 1) {
        this.reload?.request()
      }
      this.lastSequence = Math.max(this.lastSequence, event.sequence)
    }
    this.queued.push(event)
    this.flushTimer ??= this.clock.setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, FLUSH_MS)
  }

  private flush(): void {
    const batch = this.queued
    this.queued = []
    let turn = this.snapshot.turn
    let stopped = this.snapshot.stopped
    for (const event of batch) {
      const kind = readWireKind(event.kind)
      // A subagent's turn is not the chat's.
      if (!kind.startsWith('turn.') || event.data['subagent']) {
        continue
      }
      const running = kind === 'turn.started'
      stopped &&= !running
      turn = { running, at: this.clock.now() }
      this.turnOver = !running
      if (running && this.settled.size > 0) {
        // The last turn is stored: its live copy has nothing left to add.
        this.live = this.live.filter((held) => !this.settled.has(held))
        this.settled.clear()
      }
      if (!running) {
        this.reload?.request()
      }
    }
    this.live = appendAgentEventBatch(this.live, batch)
    this.publish({ ...this.view(), turn, stopped })
  }


  private async read(): Promise<void> {
    const first = this.snapshot.phase !== 'ready'
    const turnOver = this.turnOver
    const live = this.live
    try {
      // The digest first: a change between the two reads costs one more read,
      // never a missed one.
      const digest = await this.api.forestDigest(this.sessionId)
      const history = digest.history ?? digest.all
      const reads: Promise<void>[] = []
      if (history !== this.historyDigest) {
        reads.push(this.readHistory())
      }
      if (digest.all !== this.digest) {
        reads.push(this.readForest())
      }
      if (reads.length > 0) {
        await Promise.all(reads)
        this.historyDigest = history
        this.digest = digest.all
        await this.readTips()
      }
      if (turnOver && this.turnOver) {
        this.settled = new Set(live)
      }
      const view = this.view()
      this.publish({
        ...view,
        // A finished turn is stored whole. A message the Mac took but stored
        // in other words (it hides secrets) would otherwise wait for ever.
        ...(turnOver && this.turnOver ? { sent: view.sent.filter((message) => message.status !== 'sent') } : {}),
        phase: 'ready',
        error: null,
        worker: this.worker,
        branches: branchTips([...this.stored.entries, ...[...this.tipPaths.values()].flat()], this.leaves, this.stored.leaf),
        earlier: { ...this.snapshot.earlier, available: this.anchor() !== null }
      })
    } catch (error) {
      if (first && !isRequestError(error, 'offline') && !isRequestError(error, 'disconnected')) {
        this.publish({ phase: 'failed', error })
      }
    }
  }

  /** The newest whole turns, in bytes a phone can carry. */
  private async readHistory(): Promise<void> {
    const page = await this.historyPage()
    this.store({ entries: mergeEntries(this.stored.entries, page.entries), leaf: page.head?.activeEntryId ?? null })
  }

  private async historyPage(): Promise<Pick<HistoryPage, 'entries' | 'head'>> {
    if (!this.historyMissing) {
      try {
        const page = await this.api.history(this.sessionId, { maxEntries: WINDOW_ENTRIES, maxBytes: PAGE_BYTES })
        this.keepCursor(page)
        return page
      } catch (error) {
        if (!isMissingMethod(error)) {
          throw error
        }
        this.historyMissing = true
      }
    }
    return this.api.forest(this.sessionId, WINDOW_ENTRIES)
  }

  /** What the history leaves out: the other branches' tips and this chat's worker record. */
  private async readForest(): Promise<void> {
    const forest = await this.api.forest(this.sessionId, 1)
    this.worker = forest.workerRuntimes?.find((runtime) => runtime.sessionId === this.sessionId) ?? null
    this.leaves = forest.leaves ?? []
  }

  /**
   * The page before `anchor`. Past a history page the Mac's cursor bounds it
   * in bytes; on another branch, which history never read, it goes by entries.
   */
  private async earlierPage(anchor: string): Promise<{ entries: readonly SessionEntry[]; hasMore: boolean }> {
    const cursor = this.cursors.get(anchor)
    if (cursor === undefined) {
      return this.api.earlier(this.sessionId, anchor, EARLIER_ENTRIES)
    }
    const page = await this.api.history(this.sessionId, { cursor, maxEntries: EARLIER_ENTRIES, maxBytes: PAGE_BYTES })
    this.keepCursor(page)
    return { entries: page.entries, hasMore: !!page.olderCursor }
  }

  private keepCursor(page: HistoryPage): void {
    const oldest = page.entries[0]
    if (oldest === undefined) {
      return
    }
    if (page.olderCursor) {
      this.cursors.set(oldest.id, page.olderCursor)
    } else {
      this.roots.add(oldest.id)
    }
  }

  /** The next read brings everything again, whatever the digests say. */
  private forget(): void {
    this.digest = null
    this.historyDigest = null
  }

  private async readTips(): Promise<void> {
    const held = new Set(this.stored.entries.map((entry) => entry.id))
    const unread = this.leaves.filter((leaf) => !held.has(leaf.id) && !this.tipPaths.has(leaf.id))
    await Promise.all(
      // A tip that cannot be read now is listed without its words and read again next time.
      unread.map((leaf) =>
        this.api.earlier(this.sessionId, leaf.id, TIP_ENTRIES).then(
          (page) => void this.tipPaths.set(leaf.id, page.entries),
          () => {}
        )
      )
    )
  }

  private store(next: Stored): void {
    this.stored = next
    this.storedItems = projectSessionConversation([...next.entries], next.leaf)
    this.lastSequence = Math.max(this.lastSequence, next.entries.at(-1)?.sequence ?? 0)
  }

  private anchor(): string | null {
    const anchor = earlierAnchor(this.stored.entries, this.stored.leaf)
    return anchor !== null && !this.roots.has(anchor) ? anchor : null
  }


  private view(): Pick<FeedSnapshot, 'rows' | 'items' | 'asks' | 'sent' | 'background'> {
    const items = composeTranscript(this.storedItems, reduceConversation(this.live))
    const answered = answeredPending(this.snapshot.sent, items)
    return {
      rows: groupItems(items),
      items,
      asks: items.filter((item) => ASK_TYPES.has(item.type) && item.status === 'pending'),
      sent: answered.size ? this.snapshot.sent.filter((_, index) => !answered.has(index)) : this.snapshot.sent,
      background: {
        items: items.filter((item) => isToolItem(item) && toolCallDisplay(item).background),
        latestTurn: items.at(-1)?.turn ?? 0
      }
    }
  }

  private mark(id: string, status: SentMessage['status'], error?: unknown): void {
    this.publish({
      sent: this.snapshot.sent.map((message) => (message.id === id ? { ...message, status, error } : message))
    })
  }

  private publish(change: Partial<FeedSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change }
    for (const listener of this.listeners) {
      listener()
    }
  }
}

// A few chats stay warm per Mac, so going back to one paints at once. They
// live in memory only, and go with the connection when a Mac is forgotten.
const WARM_CHATS = 6
const feeds = new WeakMap<HostConnection, Map<string, SessionFeed>>()

export function sessionFeed(connection: HostConnection, sessionId: string): SessionFeed {
  const held = feeds.get(connection) ?? new Map<string, SessionFeed>()
  feeds.set(connection, held)
  const feed = held.get(sessionId) ?? new SessionFeed(connection, sessionId)
  held.delete(sessionId)
  held.set(sessionId, feed)
  for (const id of held.keys()) {
    if (held.size <= WARM_CHATS) {
      break
    }
    held.delete(id)
  }
  return feed
}
