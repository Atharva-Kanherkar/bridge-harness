import type { DeviceKey } from '../encryption/auth'
import type { RandomBytes } from '../encryption/primitives'
import type { LogEvent } from '../../diagnostics/connection-log'
import { systemClock, type Clock, type TimerHandle } from '../clock'
import { encodeRequest, parseIncoming } from '../rpc/envelope'
import { isRequestError, RequestError } from '../rpc/errors'
import { RequestTracker } from '../rpc/request-tracker'
import { StreamRegistry } from '../rpc/stream-registry'
import { CLASS_TIMEOUT_MS, timeoutFor } from '../rpc/timeouts'
import { reconnectDelay } from './backoff'
import { describeFailure, openSession, SessionError, type Session, type SessionFailure } from './session'
import {
  gateHandshake,
  gateHandshakeError,
  gateSignIn,
  PHONE_RPC_VERSION,
  type MacInfo
} from './version-gate'
import type { Dial } from './wire'

export const SESSION_DEADLINE_MS = 10_000
export const LIVENESS_IDLE_MS = 20_000
export const LIVENESS_TIMEOUT_MS = 8_000
export const THROTTLED_RETRY_MS = 60_000

export type BlockReason = 'revoked' | 'unknown_device' | 'mac_key_changed' | 'update_mac' | 'update_phone'

export type RetryReason =
  | 'unreachable'
  | 'timeout'
  | 'closed'
  | 'throttled'
  | 'handshake'
  | 'protocol'
  | 'dropped'
  | 'watchdog'

export type ConnectionState =
  | { status: 'idle' }
  | { status: 'connecting'; attempt: number; endpoint: string }
  | { status: 'online'; endpoint: string; since: number; mac: MacInfo }
  | { status: 'waiting'; attempt: number; retryAt: number; reason: RetryReason }
  | { status: 'paused' }
  | { status: 'blocked'; reason: BlockReason }
  | { status: 'stopped' }

export type HostTarget = {
  hostId: string
  hostKey: Uint8Array
  deviceId: string
  device: DeviceKey
  endpoints: readonly string[]
  lastGoodEndpoint?: string | undefined
}

export type HostConnectionOptions = {
  target: HostTarget
  dial: Dial
  client: { name: string; version: string }
  clock?: Clock
  jitter?: () => number
  random?: RandomBytes
  log?: (event: LogEvent, detail?: string) => void
  onLastGoodEndpoint?: (endpoint: string) => void
}

export function endpointOrder(lastGood: string | undefined, endpoints: readonly string[]): string[] {
  if (lastGood === undefined || !endpoints.includes(lastGood)) {
    return [...endpoints]
  }
  return [lastGood, ...endpoints.filter((endpoint) => endpoint !== lastGood)]
}

function blockFor(failure: SessionFailure): BlockReason | null {
  if (failure.kind === 'handshake' && failure.code === 'host_key_mismatch') {
    return 'mac_key_changed'
  }
  if (failure.kind !== 'refused') {
    return null
  }
  switch (failure.code) {
    case 'revoked':
      return 'revoked'
    case 'unknown_device':
    case 'bad_proof':
    case 'ticket_used':
    case 'ticket_expired':
      return 'unknown_device'
    case 'incompatible':
      return 'update_phone'
    default:
      return null
  }
}

function retryFor(failure: SessionFailure | null): RetryReason {
  switch (failure?.kind) {
    case 'timeout':
      return 'timeout'
    case 'closed':
      return 'closed'
    case 'handshake':
      return 'handshake'
    case 'protocol':
      return 'protocol'
    default:
      return 'unreachable'
  }
}

type Slot = { session: Session | null; abort: AbortController }

export class HostConnection {
  readonly hostId: string
  readonly streams: StreamRegistry

  private state: ConnectionState = { status: 'idle' }
  private readonly listeners = new Set<() => void>()
  private readonly tracker: RequestTracker
  private readonly clock: Clock
  private readonly jitter: () => number

  private current: Slot | null = null
  private generation = 0
  private dialing = false
  private redialAfter = false
  private attempt = 0
  private foreground = true
  private lastGood: string | undefined
  private lastInboundAt = 0
  private retryTimer: TimerHandle | null = null
  private watchdogTimer: TimerHandle | null = null
  private pinging = false

  constructor(private readonly options: HostConnectionOptions) {
    this.hostId = options.target.hostId
    this.clock = options.clock ?? systemClock
    this.jitter = options.jitter ?? Math.random
    this.lastGood = options.target.lastGoodEndpoint
    this.tracker = new RequestTracker(this.clock)
    this.streams = new StreamRegistry((problem) => this.log('stream_error', `${problem.method} ${problem.stage}`))
  }

  getState(): ConnectionState {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  start(): void {
    if (this.state.status === 'idle') {
      this.connect()
    }
  }

  stop(): void {
    if (this.state.status === 'stopped') {
      return
    }
    this.generation++
    this.clearRetry()
    this.closeSession()
    this.setState({ status: 'stopped' })
    this.log('stopped')
  }

  setForeground(foreground: boolean): void {
    if (foreground === this.foreground || this.state.status === 'stopped') {
      return
    }
    this.foreground = foreground
    if (!foreground) {
      this.generation++
      this.clearRetry()
      this.closeSession()
      if (this.state.status !== 'blocked') {
        this.setState({ status: 'paused' })
      }
      this.log('paused')
      return
    }
    this.log('resumed')
    if (this.state.status !== 'blocked') {
      this.attempt = 0
      this.connect()
    }
  }

  networkChanged(): void {
    const status = this.state.status
    if (status === 'stopped' || status === 'blocked' || status === 'paused' || status === 'idle') {
      return
    }
    this.log('network')
    if (status === 'online') {
      this.ping()
      return
    }
    this.attempt = 0
    this.connect()
  }

  reconnect(): void {
    const status = this.state.status
    if (status === 'stopped' || status === 'online' || !this.foreground) {
      return
    }
    this.attempt = 0
    if (status === 'blocked') {
      this.setState({ status: 'idle' })
    }
    this.connect()
  }

  request(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<unknown> {
    if (this.state.status !== 'online') {
      return Promise.reject(RequestError.offline(method))
    }
    return this.call(method, params, options?.timeoutMs ?? timeoutFor(method))
  }

  private connect(): void {
    if (this.state.status === 'stopped' || !this.foreground) {
      return
    }
    this.clearRetry()
    if (this.dialing) {
      this.redialAfter = true
      return
    }
    this.dialing = true
    void this.dial(this.generation).finally(() => {
      this.dialing = false
      if (this.redialAfter) {
        this.redialAfter = false
        const status = this.state.status
        if (status !== 'online' && status !== 'blocked' && status !== 'stopped') {
          this.attempt = 0
          this.connect()
        }
      }
    })
  }

  private async dial(generation: number): Promise<void> {
    const startedAt = this.clock.now()
    const target = this.options.target
    let lastFailure: SessionFailure | null = null
    for (const endpoint of endpointOrder(this.lastGood, target.endpoints)) {
      if (generation !== this.generation) {
        return
      }
      this.setState({ status: 'connecting', attempt: this.attempt, endpoint })
      this.log('dial', endpoint)
      const slot: Slot = { session: null, abort: new AbortController() }
      this.current = slot
      let session: Session
      try {
        session = await openSession({
          dial: this.options.dial,
          endpoint,
          hostKey: target.hostKey,
          signIn: { method: 'device-key', device: target.device, deviceId: target.deviceId },
          timeoutMs: SESSION_DEADLINE_MS,
          clock: this.clock,
          signal: slot.abort.signal,
          ...(this.options.random ? { random: this.options.random } : {}),
          onLine: (line) => this.onLine(slot, line),
          onClose: (reason) => this.onSessionClosed(slot, reason)
        })
      } catch (error) {
        if (this.current === slot) {
          this.current = null
        }
        const failure: SessionFailure = error instanceof SessionError ? error.failure : { kind: 'protocol' }
        if (generation !== this.generation) {
          return
        }
        this.log('failed', `${endpoint} ${describeFailure(failure)}`)
        const block = blockFor(failure)
        if (block) {
          this.block(block)
          return
        }
        if (failure.kind === 'refused' && failure.code === 'throttled') {
          this.scheduleRetry('throttled', THROTTLED_RETRY_MS)
          return
        }
        lastFailure = failure
        continue
      }
      if (generation !== this.generation || this.current !== slot) {
        session.close()
        return
      }
      slot.session = session
      await this.finishHandshake(slot, session, generation, startedAt)
      return
    }
    if (generation === this.generation) {
      this.scheduleRetry(retryFor(lastFailure))
    }
  }

  private async finishHandshake(slot: Slot, session: Session, generation: number, startedAt: number): Promise<void> {
    this.lastInboundAt = this.clock.now()
    const signIn = gateSignIn(session.signIn)
    if (!signIn.ok) {
      this.block(signIn.update === 'mac' ? 'update_mac' : 'update_phone')
      return
    }
    const remaining = Math.max(1_000, startedAt + SESSION_DEADLINE_MS - this.clock.now())
    let result: unknown
    try {
      result = await this.call(
        'protocol/handshake',
        { protocolVersion: PHONE_RPC_VERSION, client: this.options.client },
        Math.min(remaining, CLASS_TIMEOUT_MS.probe)
      )
    } catch (error) {
      if (generation !== this.generation) {
        return
      }
      const gate = isRequestError(error, 'rpc') ? gateHandshakeError(error.code, error.data) : null
      if (gate && !gate.ok) {
        this.block(gate.update === 'mac' ? 'update_mac' : 'update_phone')
        return
      }
      this.log('failed', `${session.endpoint} handshake (${isRequestError(error) ? error.kind : 'error'})`)
      this.closeSession()
      this.scheduleRetry('handshake')
      return
    }
    if (generation !== this.generation) {
      return
    }
    if (this.current !== slot) {
      this.scheduleRetry('closed')
      return
    }
    const gate = gateHandshake(result)
    if (!gate.ok) {
      if (gate.update) {
        this.block(gate.update === 'mac' ? 'update_mac' : 'update_phone')
      } else {
        this.log('failed', `${session.endpoint} handshake (unreadable)`)
        this.closeSession()
        this.scheduleRetry('protocol')
      }
      return
    }
    this.attempt = 0
    if (this.lastGood !== session.endpoint) {
      this.lastGood = session.endpoint
      this.options.onLastGoodEndpoint?.(session.endpoint)
    }
    this.setState({
      status: 'online',
      endpoint: session.endpoint,
      since: this.clock.now(),
      mac: { serverVersion: gate.serverVersion, protocol: gate.protocol }
    })
    this.log('online', session.endpoint)
    this.armWatchdog()
    void this.streams.resumeAll()
  }

  private scheduleRetry(reason: RetryReason, fixedDelayMs?: number): void {
    if (!this.foreground || this.state.status === 'stopped') {
      return
    }
    this.clearRetry()
    this.attempt += 1
    const delay = fixedDelayMs ?? reconnectDelay(this.attempt, this.jitter)
    this.setState({ status: 'waiting', attempt: this.attempt, retryAt: this.clock.now() + delay, reason })
    this.log('retry', `${reason} in ${delay}ms`)
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null
      this.connect()
    }, delay)
  }

  private block(reason: BlockReason): void {
    this.clearRetry()
    this.closeSession()
    this.setState({ status: 'blocked', reason })
    this.log('blocked', reason)
  }

  private call(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const session = this.current?.session
    if (!session) {
      return Promise.reject(RequestError.offline(method))
    }
    const { id, reply } = this.tracker.start(method, timeoutMs)
    if (!session.send(encodeRequest(id, method, params))) {
      this.tracker.abandon(id, RequestError.disconnected)
    }
    return reply
  }

  private onLine(slot: Slot, line: string): void {
    if (this.current !== slot) {
      return
    }
    this.lastInboundAt = this.clock.now()
    const message = parseIncoming(line)
    if (!message) {
      this.log('bad_line')
      return
    }
    switch (message.kind) {
      case 'success':
        if (!this.tracker.succeed(message.id, message.result)) {
          this.log('late_reply')
        }
        return
      case 'failure':
        if (message.id === null || !this.tracker.fail(message.id, message.error)) {
          this.log(message.id === null ? 'bad_line' : 'late_reply', String(message.error.code))
        }
        return
      case 'notification':
        this.streams.dispatch(message.method, message.params)
        return
    }
  }

  private onSessionClosed(slot: Slot, reason: string): void {
    if (this.current !== slot) {
      return
    }
    const wasOnline = this.state.status === 'online'
    this.detach()
    if (wasOnline) {
      this.log('dropped', reason)
      this.scheduleRetry('dropped')
    }
  }

  private closeSession(): void {
    const slot = this.current
    this.detach()
    slot?.session?.close()
    slot?.abort.abort()
  }

  private detach(): void {
    this.current = null
    this.clearWatchdog()
    this.pinging = false
    this.tracker.failAll()
  }

  private armWatchdog(): void {
    this.clearWatchdog()
    const wait = Math.max(0, this.lastInboundAt + LIVENESS_IDLE_MS - this.clock.now())
    this.watchdogTimer = this.clock.setTimeout(() => {
      this.watchdogTimer = null
      if (this.clock.now() - this.lastInboundAt >= LIVENESS_IDLE_MS) {
        this.ping()
      } else {
        this.armWatchdog()
      }
    }, wait)
  }

  private ping(): void {
    if (this.state.status !== 'online' || this.pinging) {
      return
    }
    const slot = this.current
    this.pinging = true
    this.clearWatchdog()
    this.call('health/health', undefined, LIVENESS_TIMEOUT_MS).then(
      () => this.afterPing(slot, null),
      (error: unknown) => this.afterPing(slot, error)
    )
  }

  private afterPing(slot: Slot | null, error: unknown): void {
    if (this.current !== slot || slot === null) {
      return
    }
    this.pinging = false
    if (error === null || isRequestError(error, 'rpc')) {
      this.armWatchdog()
      return
    }
    this.log('watchdog', isRequestError(error) ? error.kind : 'error')
    this.closeSession()
    this.scheduleRetry('watchdog')
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      this.clock.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      this.clock.clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }

  private setState(next: ConnectionState): void {
    this.state = next
    for (const listener of this.listeners) {
      listener()
    }
  }

  private log(event: LogEvent, detail?: string): void {
    this.options.log?.(event, detail)
  }
}
