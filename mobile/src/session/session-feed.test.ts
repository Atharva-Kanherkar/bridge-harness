import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dropAll, pairedPhone, reach, supervise } from '../testing/fixtures'
import { MockChats } from '../testing/mock-mac/chats'
import { MacRefusal } from '../testing/mock-mac/mac'
import { RPC_CODES } from '../transport/rpc/errors'
import { EARLIER_ENTRIES, PAGE_BYTES, SessionFeed, sessionFeed, WINDOW_ENTRIES } from './session-feed'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Handle = (method: string, params: unknown) => unknown

async function openChat(prepare: (chats: MockChats) => void = () => {}, intercept?: (next: Handle) => Handle) {
  const chats = new MockChats({ paceMs: 20 })
  chats.addChat({ id: 's1' })
  prepare(chats)
  const handle = intercept ? intercept(chats.handle) : chats.handle
  const { mac, network, credential } = await pairedPhone({ handle })
  chats.attach(mac)
  const { connection } = supervise(credential, network)
  connection.start()
  await reach(connection, 'online')
  const feed = new SessionFeed(connection, 's1')
  const close = feed.subscribe(() => {})
  await vi.advanceTimersByTimeAsync(200)
  const reads = (method: string): number => mac.calls.filter((call) => call === method).length
  return { chats, mac, connection, feed, close, reads }
}

/** The transcript as one string per row. */
function shown(feed: SessionFeed): string[] {
  return feed.getSnapshot().rows.map((row) =>
    row.kind === 'item' ? `${row.item.role ?? row.item.type}: ${row.item.text}` : `${row.kind} ${row.items.length}`
  )
}

const say = (chats: MockChats, role: 'user' | 'assistant', text: string): void =>
  void chats.addEntry('s1', `${role}.message`, { role, text, ...(role === 'assistant' ? { itemId: `i-${text}` } : {}) })

describe('reading a chat', () => {
  it('shows the stored transcript, oldest first', async () => {
    const { feed } = await openChat((chats) => {
      say(chats, 'user', 'hello')
      say(chats, 'assistant', 'hi')
    })
    expect(feed.getSnapshot().phase).toBe('ready')
    expect(shown(feed)).toEqual(['user: hello', 'assistant: hi'])
  })

  it('says when the first read failed, and tries again when asked', async () => {
    let broken = true
    const { feed } = await openChat(undefined, (next) => (method, params) => {
      if (broken && method === 'sessions/get_session_history') {
        throw new MacRefusal('disk I/O error')
      }
      return next(method, params)
    })
    expect(feed.getSnapshot().phase).toBe('failed')
    broken = false
    feed.retry()
    await vi.advanceTimersByTimeAsync(50)
    expect(feed.getSnapshot().phase).toBe('ready')
  })

  it('pages back one page at a time, without repeats, to the first message', async () => {
    const total = WINDOW_ENTRIES + EARLIER_ENTRIES + 5
    const { feed, reads } = await openChat((chats) => {
      for (let index = 0; index < total; index++) {
        say(chats, 'user', `m${index}`)
      }
    })
    expect(shown(feed)).toHaveLength(WINDOW_ENTRIES)
    expect(feed.getSnapshot().earlier.available).toBe(true)
    // Two asks at once are one page.
    await Promise.all([feed.loadEarlier(), feed.loadEarlier()])
    expect(shown(feed)).toHaveLength(WINDOW_ENTRIES + EARLIER_ENTRIES)
    await feed.loadEarlier()
    expect(shown(feed)).toHaveLength(total)
    expect(shown(feed)[0]).toBe('user: m0')
    expect(feed.getSnapshot().earlier.available).toBe(false)
    await feed.loadEarlier()
    expect(reads('sessions/get_session_history')).toBe(3)
    expect(reads('sessions/get_earlier_entries')).toBe(0)
  })

  it('stops a page at its bytes, and pages back from there', async () => {
    const big = 'x'.repeat(PAGE_BYTES / 4)
    const sent: Record<string, unknown>[] = []
    const { feed, reads } = await openChat(
      (chats) => {
        say(chats, 'user', 'first')
        for (let index = 0; index < 8; index++) {
          say(chats, 'assistant', `${index}${big}`)
        }
      },
      (next) => (method, params) => {
        if (method === 'sessions/get_session_history') {
          sent.push(params as Record<string, unknown>)
        }
        return next(method, params)
      }
    )
    expect(sent[0]).toEqual({ sessionId: 's1', maxEntries: WINDOW_ENTRIES, maxBytes: PAGE_BYTES })
    expect(shown(feed).length).toBeLessThan(5)
    expect(feed.getSnapshot().earlier.available).toBe(true)
    while (feed.getSnapshot().earlier.available) {
      await feed.loadEarlier()
    }
    expect(shown(feed)).toHaveLength(9)
    expect(shown(feed)[0]).toBe('user: first')
    expect(sent.slice(1).every((params) => typeof params['cursor'] === 'string')).toBe(true)
    expect(reads('sessions/get_earlier_entries')).toBe(0)
  })

  it('reads the entries from the forest on a Mac that has no history pages for phones', async () => {
    const { feed, reads } = await openChat(
      (chats) => {
        for (let index = 0; index < WINDOW_ENTRIES + 3; index++) {
          say(chats, 'user', `m${index}`)
        }
      },
      (next) => (method, params) => {
        if (method === 'sessions/get_session_history') {
          throw new MacRefusal('unknown method sessions/get_session_history', RPC_CODES.methodNotFound)
        }
        return next(method, params)
      }
    )
    expect(feed.getSnapshot().phase).toBe('ready')
    expect(shown(feed)).toHaveLength(WINDOW_ENTRIES)
    await feed.loadEarlier()
    expect(shown(feed)).toHaveLength(WINDOW_ENTRIES + 3)
    expect(reads('sessions/get_earlier_entries')).toBe(1)
    expect(reads('sessions/get_session_history')).toBe(1)
  })

  it('reads only the forest when the worker changes, and only once', async () => {
    const { chats, feed, reads } = await openChat((held) => say(held, 'user', 'go'))
    const history = reads('sessions/get_session_history')
    const forest = reads('sessions/get_session_forest')
    chats.chat('s1').worker = { resultStatus: 'reported', lifecycleState: 'completed' }
    chats.changed()
    await vi.advanceTimersByTimeAsync(3000)
    expect(feed.getSnapshot().worker).toEqual({ sessionId: 's1', resultStatus: 'reported', lifecycleState: 'completed' })
    expect(reads('sessions/get_session_history')).toBe(history)
    expect(reads('sessions/get_session_forest')).toBe(forest + 1)
  })

  it('a page that fails says so and can be asked for again', async () => {
    let broken = true
    const { feed } = await openChat(
      (chats) => {
        for (let index = 0; index < WINDOW_ENTRIES + 3; index++) {
          say(chats, 'user', `m${index}`)
        }
      },
      (next) => (method, params) => {
        if (broken && method === 'sessions/get_session_history' && (params as { cursor?: string }).cursor) {
          throw new MacRefusal('busy')
        }
        return next(method, params)
      }
    )
    await feed.loadEarlier()
    expect(feed.getSnapshot().earlier).toEqual({ available: true, loading: false, failed: true })
    broken = false
    await feed.loadEarlier()
    expect(shown(feed)).toHaveLength(WINDOW_ENTRIES + 3)
    expect(feed.getSnapshot().earlier.failed).toBe(false)
  })
  it('hands the background tool calls and the newest turn to the Work shelf', async () => {
    const { feed } = await openChat((chats) => {
      say(chats, 'user', 'build it')
      chats.addEntry('s1', 'tool.started', {
        itemId: 'b1',
        title: 'Install, build and test',
        status: 'inProgress',
        data: { type: 'backgroundTask', backgroundTask: true, background: true, command: 'bun run build > /tmp/b.log' }
      })
      chats.addEntry('s1', 'tool.started', {
        itemId: 't1',
        title: 'List files',
        status: 'completed',
        data: { type: 'commandExecution', command: 'ls' }
      })
    })
    const { background } = feed.getSnapshot()
    expect(background.items.map((item) => item.title)).toEqual(['Install, build and test'])
    expect(background.latestTurn).toBeGreaterThan(0)
  })
  it('reads its own worker record from the forest, and none for a plain chat', async () => {
    const plain = await openChat()
    expect(plain.feed.getSnapshot().worker).toBeNull()
    plain.close()
    const { feed } = await openChat((chats) => {
      chats.chat('s1').worker = { resultStatus: 'reported', lifecycleState: 'completed' }
    })
    expect(feed.getSnapshot().worker).toEqual({ sessionId: 's1', resultStatus: 'reported', lifecycleState: 'completed' })
  })
})

describe('branches', () => {
  it('lists each tip of the conversation, reading back along a branch not shown, and switches to the one picked', async () => {
    let tryA = ''
    const { feed, chats } = await openChat((mock) => {
      say(mock, 'user', 'hello')
      say(mock, 'assistant', 'hi')
      say(mock, 'user', 'try A')
      // The other branch ends in bookkeeping, so its words come only from reading back along it.
      tryA = mock.addEntry('s1', 'usage.updated', {}).id
      vi.setSystemTime(Date.now() + 60_000)
      const tryB = mock.addEntry('s1', 'user.message', { role: 'user', text: 'try B' })
      ;(tryB as { parentEntryId: string | null }).parentEntryId = mock.chat('s1').entries[1]?.id ?? null
      mock.chat('s1').leaves = [tryA]
    })
    expect(shown(feed)).toEqual(['user: hello', 'assistant: hi', 'user: try B'])
    expect(feed.getSnapshot().branches.map((tip) => [tip.said, tip.current])).toEqual([
      ['try B', true],
      ['try A', false]
    ])
    await feed.send('and the cache?', [], 'queue')
    expect(feed.getSnapshot().sent.map((message) => message.status)).toEqual(['sent'])
    await feed.activate(tryA)
    await vi.advanceTimersByTimeAsync(50)
    expect(chats.chat('s1').head).toBe(tryA)
    expect(feed.getSnapshot().sent).toEqual([])
    expect(shown(feed)).toEqual(['user: hello', 'assistant: hi', 'user: try A'])
    expect(feed.getSnapshot().branches.find((tip) => tip.current)?.said).toBe('try A')
  })
})

describe('the live stream', () => {
  it('streams a reply into one row, which its stored copy replaces', async () => {
    const { chats, feed } = await openChat()
    chats.stream('s1', 'message.delta', { itemId: 'a', role: 'assistant', text: 'Hel' })
    chats.stream('s1', 'message.delta', { itemId: 'a', role: 'assistant', text: 'lo' })
    await vi.advanceTimersByTimeAsync(150)
    expect(shown(feed)).toEqual(['assistant: Hello'])
    chats.emit('s1', 'message.completed', { itemId: 'a', role: 'assistant', text: 'Hello there', status: 'completed' })
    await vi.advanceTimersByTimeAsync(150)
    expect(shown(feed)).toEqual(['assistant: Hello there'])
    chats.changed()
    await vi.advanceTimersByTimeAsync(2000)
    expect(shown(feed)).toEqual(['assistant: Hello there'])
  })

  it('finds the stored entry of a reply drawn from the stream, reading the forest again for it', async () => {
    const { chats, feed } = await openChat()
    chats.stream('s1', 'message.delta', { itemId: 'a', role: 'assistant', text: 'Hello there' })
    await vi.advanceTimersByTimeAsync(150)
    const live = feed.getSnapshot().items.find((item) => item.role === 'assistant')
    expect(live?.entryId).toBeUndefined()
    const stored = chats.addEntry('s1', 'assistant.message', { role: 'assistant', text: 'Hello there', itemId: 'a' })
    let found: string | null = null
    if (live) {
      void feed.entryOf(live).then((entryId) => (found = entryId))
    }
    await vi.advanceTimersByTimeAsync(200)
    expect(found).toBe(stored.id)
  })

  it('draws once for a burst', async () => {
    const { chats, feed } = await openChat()
    const drawn = vi.fn<() => void>()
    feed.subscribe(drawn)
    for (let index = 0; index < 50; index++) {
      chats.stream('s1', 'message.delta', { itemId: 'a', role: 'assistant', text: 'x' })
    }
    await vi.advanceTimersByTimeAsync(99)
    expect(drawn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10)
    expect(drawn).toHaveBeenCalledTimes(1)
  })

  it('ignores another chat and draws a repeated event once', async () => {
    const { chats, mac, feed } = await openChat((held) => void held.addChat({ id: 's2' }))
    chats.emit('s2', 'message.completed', { itemId: 'z', role: 'assistant', text: 'not here' })
    const event = chats.emit('s1', 'message.completed', { itemId: 'a', role: 'assistant', text: 'once' })
    mac.notify('agent-event', event)
    mac.notify('agent-event', { nonsense: true })
    mac.notify('agent-event', null)
    await vi.advanceTimersByTimeAsync(150)
    expect(shown(feed)).toEqual(['assistant: once'])
  })

  it('a hole in the sequence reads again once, and fills it', async () => {
    const { chats, feed, reads } = await openChat((held) => say(held, 'user', 'go'))
    const before = reads('sessions/get_session_forest')
    // Stored on the Mac, but their events never reached this phone.
    say(chats, 'assistant', 'missed one')
    say(chats, 'assistant', 'missed two')
    chats.emit('s1', 'message.completed', { itemId: 'b', role: 'assistant', text: 'heard' })
    chats.emit('s1', 'message.completed', { itemId: 'c', role: 'assistant', text: 'heard too' })
    await vi.advanceTimersByTimeAsync(3000)
    expect(shown(feed)).toEqual(['user: go', 'assistant: missed one', 'assistant: missed two', 'assistant: heard', 'assistant: heard too'])
    expect(reads('sessions/get_session_forest')).toBe(before + 1)
  })

  it('skips the read when nothing changed', async () => {
    const { chats, mac, reads } = await openChat((held) => say(held, 'user', 'go'))
    const before = reads('sessions/get_session_forest')
    for (let index = 0; index < 20; index++) {
      mac.notify('state-changed', {})
    }
    mac.notify('stream-lagged', { dropped: 3 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(reads('sessions/get_session_forest')).toBe(before)
    expect(reads('sessions/get_session_forest_digest')).toBe(2)
    chats.stop()
  })

  it('a reconnect reads again and drops a half-streamed message for its stored copy', async () => {
    const { chats, mac, connection, feed } = await openChat()
    chats.stream('s1', 'message.delta', { itemId: 'a', role: 'assistant', text: 'The first ha' })
    await vi.advanceTimersByTimeAsync(150)
    await dropAll(mac)
    chats.addEntry('s1', 'assistant.message', { itemId: 'a', role: 'assistant', text: 'The first half and the rest' })
    await reach(connection, 'online')
    await vi.advanceTimersByTimeAsync(500)
    expect(shown(feed)).toEqual(['assistant: The first half and the rest'])
  })

  it('stops listening when the screen closes', async () => {
    const { chats, feed, close, reads } = await openChat()
    close()
    const before = reads('sessions/get_session_forest_digest')
    chats.emit('s1', 'message.completed', { itemId: 'a', role: 'assistant', text: 'later' })
    chats.changed()
    await vi.advanceTimersByTimeAsync(5000)
    expect(shown(feed)).toEqual([])
    expect(reads('sessions/get_session_forest_digest')).toBe(before)
  })
})

describe('sending', () => {
  it('shows the message at once and the stored one takes its place, also when the text repeats', async () => {
    const { chats, feed } = await openChat((held) => {
      say(held, 'user', 'continue')
      say(held, 'assistant', 'done')
    })
    await vi.advanceTimersByTimeAsync(1000)
    const sending = feed.send('continue', [])
    expect(feed.getSnapshot().sent.map((message) => [message.text, message.status])).toEqual([['continue', 'sending']])
    await expect(sending).resolves.toBe('sent')
    await vi.advanceTimersByTimeAsync(200)
    expect(feed.getSnapshot().sent).toEqual([])
    expect(shown(feed).filter((row) => row === 'user: continue')).toHaveLength(2)
    expect(feed.getSnapshot().turn?.running).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(feed.getSnapshot().turn?.running).toBe(false)
    expect(shown(feed).at(-1)).toContain('assistant: Here is what I found')
    expect(shown(feed).filter((row) => row.startsWith('user: continue'))).toHaveLength(2)
    expect(chats.submitted).toHaveLength(1)
  })

  it('a command the Mac answers itself leaves no message behind', async () => {
    const { chats, feed } = await openChat()
    await expect(feed.send('/compact', [])).resolves.toBe('sent')
    expect(feed.getSnapshot().sent).toEqual([])
    expect(chats.submitted).toEqual([{ sessionId: 's1', text: '/compact', attachments: 0 }])
  })

  it('a command the Mac marks as handled leaves no message and no turn behind', async () => {
    const { feed } = await openChat()
    await expect(feed.send('/context', [])).resolves.toBe('sent')
    expect(feed.getSnapshot().sent).toEqual([])
    expect(feed.getSnapshot().turn?.running ?? false).toBe(false)
  })

  it('a message during a turn goes with the chat’s choice, and a queued one waits for the turn', async () => {
    const { chats, feed } = await openChat()
    void feed.send('start', [])
    await vi.advanceTimersByTimeAsync(30)
    await feed.send('also the docs', [], 'queue')
    expect(chats.submitted.at(-1)).toEqual({ sessionId: 's1', text: 'also the docs', attachments: 0, activeTurnInput: 'queue' })
    expect(shown(feed).filter((row) => row === 'user: also the docs')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(chats.submitted.map((sent) => sent.text)).toEqual(['start', 'also the docs', 'also the docs'])
  })

  it('sends photos as the desktop does', async () => {
    const { chats, feed } = await openChat()
    const sending = feed.send('', [{ base64Data: 'aGk=', mediaType: 'image/png' }])
    expect(feed.getSnapshot().sent[0]?.images).toEqual(['data:image/png;base64,aGk='])
    await sending
    expect(chats.submitted).toEqual([{ sessionId: 's1', text: '', attachments: 1 }])
    await vi.advanceTimersByTimeAsync(5000)
    const drawn = JSON.stringify(feed.getSnapshot())
    expect(drawn).toContain('data:image/png;base64,aGk=')
  })

  it('a refusal takes the message back and throws', async () => {
    const { feed } = await openChat(undefined, (next) => (method, params) => {
      if (method === 'sessions/submit_input') {
        throw new MacRefusal('Sign in to Claude first')
      }
      return next(method, params)
    })
    await expect(feed.send('hi', [])).rejects.toThrow('Sign in to Claude first')
    expect(feed.getSnapshot().sent).toEqual([])
  })

  it('no answer keeps the message as unknown and never sends it again', async () => {
    const { mac, feed, connection, reads } = await openChat(undefined, (next) => (method, params) =>
      method === 'sessions/submit_input' ? new Promise(() => {}) : next(method, params)
    )
    const sending = feed.send('hi', [])
    await vi.advanceTimersByTimeAsync(100)
    await dropAll(mac)
    await expect(sending).resolves.toBe('unknown')
    expect(feed.getSnapshot().sent.map((message) => message.status)).toEqual(['unknown'])
    await reach(connection, 'online')
    await vi.advanceTimersByTimeAsync(2000)
    expect(reads('sessions/submit_input')).toBe(1)
    expect(feed.getSnapshot().sent).toHaveLength(1)
  })

  it('an unknown message that did arrive is replaced by the stored one', async () => {
    const { mac, feed, connection } = await openChat(undefined, (next) => (method, params) => {
      const answer = next(method, params)
      return method === 'sessions/submit_input' ? new Promise(() => {}) : answer
    })
    const sending = feed.send('hi', [])
    await vi.advanceTimersByTimeAsync(10)
    await dropAll(mac)
    await sending
    await reach(connection, 'online')
    await vi.advanceTimersByTimeAsync(5000)
    expect(feed.getSnapshot().sent).toEqual([])
    expect(shown(feed).filter((row) => row === 'user: hi')).toHaveLength(1)
  })

  it('a message the Mac stored in other words goes once its turn is over', async () => {
    const { feed } = await openChat(undefined, (next) => (method, params) =>
      method === 'sessions/submit_input' ? next(method, { ...(params as object), text: 'key [hidden]' }) : next(method, params)
    )
    await feed.send('key not-a-real-secret', [])
    await vi.advanceTimersByTimeAsync(8000)
    expect(feed.getSnapshot().sent).toEqual([])
  })

  it('a new chat’s first message stays as failed for its screen to give back', async () => {
    const { feed } = await openChat(undefined, (next) => (method, params) => {
      if (method === 'sessions/submit_input') {
        throw new MacRefusal('no')
      }
      return next(method, params)
    })
    await feed.sendFirst('start', [])
    const [message] = feed.getSnapshot().sent
    expect(message).toMatchObject({ text: 'start', status: 'failed' })
    feed.dismiss(message?.id ?? '')
    expect(feed.getSnapshot().sent).toEqual([])
  })

  it('stop interrupts the turn', async () => {
    const { feed, reads } = await openChat()
    await feed.send('hi', [])
    await vi.advanceTimersByTimeAsync(200)
    await feed.interrupt()
    await vi.advanceTimersByTimeAsync(200)
    expect(reads('sessions/interrupt_turn')).toBe(1)
    expect(feed.getSnapshot().turn?.running).toBe(false)
    expect(feed.getSnapshot().stopped).toBe(true)
    // The next message is a new turn: it was not stopped.
    await feed.send('again', [])
    expect(feed.getSnapshot().stopped).toBe(false)
  })
})

describe('what waits on the person', () => {
  it('lists open asks oldest first and drops one once answered', async () => {
    const { chats, feed } = await openChat()
    const first = chats.emit('s1', 'permission.requested', {
      title: 'Run a command',
      status: 'pending',
      data: { command: 'ls', actions: [{ decision: 'accept', label: 'Allow' }] }
    })
    const second = chats.emit('s1', 'question.requested', {
      title: 'Question',
      status: 'pending',
      data: { questions: [{ id: 'q', question: 'Which?', options: ['a', 'b'] }] }
    })
    await vi.advanceTimersByTimeAsync(150)
    expect(feed.getSnapshot().asks.map((ask) => ask.eventId)).toEqual([first.id, second.id])
    await feed.resolveApproval(first.id, 'accept', undefined)
    await vi.advanceTimersByTimeAsync(150)
    expect(feed.getSnapshot().asks.map((ask) => ask.eventId)).toEqual([second.id])
    await feed.resolveQuestion(second.id, 'answer', { q: ['a'] })
    await vi.advanceTimersByTimeAsync(2000)
    expect(feed.getSnapshot().asks).toEqual([])
    expect(chats.answered).toEqual([
      { sessionId: 's1', eventId: first.id, decision: 'accept' },
      { sessionId: 's1', eventId: second.id, action: 'answer', answers: { q: ['a'] } }
    ])
  })
})

it('keeps a few chats warm per connection', async () => {
  const { connection } = await openChat()
  const first = sessionFeed(connection, 'a')
  expect(sessionFeed(connection, 'a')).toBe(first)
  for (const id of ['b', 'c', 'd', 'e', 'f', 'g']) {
    sessionFeed(connection, id)
  }
  expect(sessionFeed(connection, 'a')).not.toBe(first)
})
