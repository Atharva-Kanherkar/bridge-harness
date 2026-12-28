import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeRequest, parseIncoming } from './envelope'
import { isRequestError, RequestError } from './errors'
import { RequestTracker } from './request-tracker'
import { StreamRegistry, type StreamProblem } from './stream-registry'
import { timeoutFor } from './timeouts'

describe('envelope', () => {
  it('reads successes, failures and notifications', () => {
    expect(parseIncoming('{"jsonrpc":"2.0","id":3,"result":null}')).toEqual({ kind: 'success', id: 3, result: null })
    expect(parseIncoming('{"jsonrpc":"2.0","id":4,"error":{"code":-32601,"message":"nope"}}')).toEqual({
      kind: 'failure',
      id: 4,
      error: { code: -32601, message: 'nope' }
    })
    expect(parseIncoming('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"parse","data":{"at":1}}}')).toEqual({
      kind: 'failure',
      id: null,
      error: { code: -32700, message: 'parse', data: { at: 1 } }
    })
    expect(parseIncoming('{"jsonrpc":"2.0","method":"attention/changed","params":{"n":1}}')).toEqual({
      kind: 'notification',
      method: 'attention/changed',
      params: { n: 1 }
    })
  })

  it('refuses anything that is not exactly one JSON-RPC message', () => {
    for (const line of [
      'not json',
      '[]',
      'null',
      '{"jsonrpc":"1.0","id":1,"result":1}',
      '{"jsonrpc":"2.0","id":1}',
      '{"jsonrpc":"2.0","id":1,"result":1,"error":{"code":1,"message":"x"}}',
      '{"jsonrpc":"2.0","id":"a","result":1}',
      '{"jsonrpc":"2.0","id":1,"result":1,"extra":true}',
      '{"jsonrpc":"2.0","method":""}'
    ]) {
      expect(parseIncoming(line)).toBeNull()
    }
  })

  it('leaves params out of a request without them', () => {
    expect(encodeRequest(1, 'health/health')).toBe('{"jsonrpc":"2.0","id":1,"method":"health/health"}')
    expect(JSON.parse(encodeRequest(2, 'x/y', { a: 1 }))).toEqual({ jsonrpc: '2.0', id: 2, method: 'x/y', params: { a: 1 } })
  })

  it('gives probes a short timeout, a clone minutes, and everything else the read default', () => {
    expect(timeoutFor('health/health')).toBeLessThan(timeoutFor('sessions/list_sessions'))
    expect(timeoutFor('workspaces/clone_workspace_repo')).toBeGreaterThanOrEqual(10 * 60_000)
  })
})

describe('request tracker', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('settles each request by its id and never reuses an id', async () => {
    const tracker = new RequestTracker()
    const first = tracker.start('a/a', 1000)
    const second = tracker.start('b/b', 1000)
    expect(second.id).toBeGreaterThan(first.id)
    expect(tracker.fail(second.id, { code: 1000, message: 'bad' })).toBe(true)
    expect(tracker.succeed(first.id, 'one')).toBe(true)
    await expect(first.reply).resolves.toBe('one')
    const failure = await second.reply.catch((error: unknown) => error)
    expect(isRequestError(failure, 'rpc')).toBe(true)
    expect((failure as RequestError).code).toBe(1000)
    expect(tracker.size).toBe(0)
  })

  it('times out, then ignores the late reply', async () => {
    const tracker = new RequestTracker()
    const { id, reply } = tracker.start('slow/slow', 500)
    const outcome = reply.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(500)
    expect(isRequestError(await outcome, 'timeout')).toBe(true)
    expect(tracker.succeed(id, 'late')).toBe(false)
    expect(tracker.succeed(999, 'never sent')).toBe(false)
  })

  it('fails everything pending as disconnected on a drop, and later replies go nowhere', async () => {
    const tracker = new RequestTracker()
    const one = tracker.start('a/a', 1000)
    const two = tracker.start('b/b', 1000)
    const outcomes = Promise.all([one.reply, two.reply].map((reply) => reply.catch((error: unknown) => error)))
    tracker.failAll()
    for (const error of await outcomes) {
      expect(isRequestError(error, 'disconnected')).toBe(true)
    }
    // A reconnect keeps counting: the new request cannot collide with an old reply.
    const three = tracker.start('c/c', 1000)
    const late = three.reply.catch((error: unknown) => error)
    expect(three.id).toBeGreaterThan(two.id)
    expect(tracker.succeed(one.id, 'stale')).toBe(false)
    expect(tracker.size).toBe(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(isRequestError(await late, 'timeout')).toBe(true)
  })
})

describe('stream registry', () => {
  it('delivers to the method it listens for, and a throwing listener does not stop the rest', () => {
    const problems: StreamProblem[] = []
    const registry = new StreamRegistry((problem) => problems.push(problem))
    const seen: unknown[] = []
    registry.add({
      method: 'terminal-frame',
      onEvent: () => {
        throw new Error('boom')
      }
    })
    registry.add({ method: 'terminal-frame', onEvent: (params) => seen.push(params) })
    registry.add({ method: 'agent-event', onEvent: () => seen.push('wrong') })
    registry.dispatch('terminal-frame', { seq: 1 })
    expect(seen).toEqual([{ seq: 1 }])
    expect(problems).toEqual([{ method: 'terminal-frame', stage: 'event', error: expect.any(Error) }])
  })

  it('resumes each live stream once after a reconnect, and never a removed one', async () => {
    const problems: StreamProblem[] = []
    const registry = new StreamRegistry((problem) => problems.push(problem))
    const resumed: string[] = []
    registry.add({ method: 'a', onEvent: () => {}, resume: async () => void resumed.push('a') })
    const stopB = registry.add({ method: 'b', onEvent: () => {}, resume: async () => void resumed.push('b') })
    registry.add({ method: 'c', onEvent: () => {} })
    registry.add({
      method: 'd',
      onEvent: () => {},
      resume: async () => {
        throw new Error('replay failed')
      }
    })
    stopB()
    await registry.resumeAll()
    expect(resumed).toEqual(['a'])
    expect(problems.map((problem) => `${problem.method} ${problem.stage}`)).toEqual(['d resume'])
    expect(registry.size).toBe(3)
  })
})
