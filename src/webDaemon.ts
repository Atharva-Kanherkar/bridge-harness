import { errorMessage } from "./errors";
import { ERROR_CODES, HANDSHAKE_METHOD, PROTOCOL_VERSION } from "./protocol/generated/protocol";

export type WebDaemonConfig = { url: string; token: string };

export type WebDaemonStatus =
  | { state: "connecting" }
  | { state: "attached" }
  | { state: "reconnecting"; reason: string }
  | { state: "refused"; message: string; cause: "unauthorized" | "incompatible_protocol" };

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

type Timer = ReturnType<typeof setTimeout>;
export type WebDaemonOptions = {
  socketFactory?: SocketFactory;
  clientVersion?: string;
  generalLanes?: number;
  githubLanes?: number;
  linkWaitMs?: number;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
};

const GENERAL_LANES = 4;
const GITHUB_LANES = 2;
const CALL_LINK_WAIT_MS = 10_000;
const CALL_TIMEOUT_MS = 300_000;
const CONNECT_TIMEOUT_MS = 30_000;
const BACKOFF_INITIAL_MS = 500;
const BACKOFF_MAX_MS = 5_000;

export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const utf8 = new TextEncoder();

export const CONNECTION_LOST = "The Bridge daemon connection was lost; reconnecting";
export const DAEMON_UNREACHABLE = "The Bridge daemon is unreachable";

export function isTransportError(message: string | undefined): boolean {
  return message === DAEMON_UNREACHABLE || message === CONNECTION_LOST;
}

const ERROR_KIND_BY_CODE = new Map<number, string>(
  Object.entries(ERROR_CODES).map(([name, code]) => [code, name]),
);

type RpcError = { code: number; message: string };

export function hostErrorEnvelope(error: RpcError): string {
  return JSON.stringify({ code: error.code, kind: ERROR_KIND_BY_CODE.get(error.code) ?? null, message: error.message }); // raw-error: builds the wire envelope that errorMessage() unwraps
}

class HandshakeRefused extends Error {
  constructor(readonly envelope: string) { super(envelope); }
}

const REFUSAL_CODES = new Set<number>([ERROR_CODES.unauthorized, ERROR_CODES.incompatible_protocol]);

type Pending = { resolve: (value: unknown) => void; reject: (reason: unknown) => void; timer: Timer };

export class DaemonSocket {
  private socket: SocketLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private closeHandlers = new Set<() => void>();

  constructor(
    private readonly factory: SocketFactory,
    private readonly config: WebDaemonConfig,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly options: { clientVersion: string; callTimeoutMs: number; connectTimeoutMs: number },
  ) {}

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (reason: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        this.close();
        reject(reason);
      };
      const deadline = setTimeout(() => fail(new Error(`${this.config.url} did not accept a connection in time`)), this.options.connectTimeoutMs);
      let socket: SocketLike;
      try {
        socket = this.factory(this.config.url);
      } catch (error) {
        fail(error);
        return;
      }
      this.socket = socket;
      socket.onmessage = event => this.receive(event.data);
      socket.onerror = () => undefined;
      socket.onclose = () => {
        fail(new Error(`${this.config.url} closed before the handshake`));
        this.shutdown();
      };
      socket.onopen = () => {
        this.request(HANDSHAKE_METHOD, {
          authToken: this.config.token,
          client: { name: "bridge-web", version: this.options.clientVersion },
          protocolVersion: PROTOCOL_VERSION,
        }).then(
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            resolve();
          },
          (error: unknown) => {
            const envelope = String(error); // raw-error: the daemon's raw envelope, classified and unwrapped below
            fail(isRefusal(envelope) ? new HandshakeRefused(envelope) : new Error(messageOf(envelope)));
          },
        );
      };
    });
  }

  get busy(): boolean {
    return this.pending.size > 0;
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.closed || !this.socket) return Promise.reject(CONNECTION_LOST);
    const id = this.nextId++;
    const frame = params === undefined
      ? { jsonrpc: "2.0", id, method }
      : { jsonrpc: "2.0", id, method, params };
    const serialized = JSON.stringify(frame);
    const bytes = utf8.encode(serialized).length;
    if (bytes > MAX_FRAME_BYTES) return Promise.reject(`request frame exceeds ${MAX_FRAME_BYTES} bytes (${method} is ${bytes})`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(`${method} did not answer in time`);
      }, this.options.callTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket!.send(serialized);
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(CONNECTION_LOST);
      }
    });
  }

  onClose(handler: () => void): void {
    if (this.closed) handler();
    else this.closeHandlers.add(handler);
  }

  close(): void {
    try { this.socket?.close(); } catch { }
    this.shutdown();
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") return;
    let frame: Record<string, unknown>;
    try { frame = JSON.parse(data); } catch { return; }
    if (!frame || typeof frame !== "object") return;
    if ("id" in frame && ("result" in frame || "error" in frame)) {
      if (typeof frame.id !== "number") return;
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if ("error" in frame) pending.reject(hostErrorEnvelope(frame.error as RpcError));
      else pending.resolve(frame.result);
      return;
    }
    if (typeof frame.method === "string" && !("id" in frame)) this.onNotification(frame.method, frame.params ?? null);
  }

  private shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(CONNECTION_LOST);
    }
    const handlers = [...this.closeHandlers];
    this.closeHandlers.clear();
    for (const handler of handlers) handler();
  }
}

function refusalCause(envelope: string): "unauthorized" | "incompatible_protocol" {
  try {
    const parsed = JSON.parse(envelope) as { code?: unknown };
    return parsed.code === ERROR_CODES.incompatible_protocol ? "incompatible_protocol" : "unauthorized";
  } catch { return "unauthorized"; }
}

function isRefusal(envelope: string): boolean {
  try {
    const parsed = JSON.parse(envelope) as { code?: unknown };
    return typeof parsed.code === "number" && REFUSAL_CODES.has(parsed.code);
  } catch { return false; }
}

type Link = { events: DaemonSocket; general: DaemonSocket[]; github: DaemonSocket[] };
type Waiter = { resolve: (link: Link) => void; reject: (reason: unknown) => void; timer: Timer };

export class WebDaemonClient {
  private link: Link | null = null;
  private waiters = new Set<Waiter>();
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  private readonly statusListeners = new Set<(status: WebDaemonStatus) => void>();
  private status: WebDaemonStatus = { state: "connecting" };
  private refusal: string | null = null;
  private stopped = false;
  private started = false;
  private suspended = false;
  private generation = 0;
  private everAttached = false;
  private rotation = 0;
  private readonly options: Required<WebDaemonOptions>;

  constructor(private readonly config: WebDaemonConfig, options: WebDaemonOptions = {}) {
    this.options = {
      socketFactory: options.socketFactory ?? (url => new WebSocket(url) as unknown as SocketLike),
      clientVersion: options.clientVersion ?? "web",
      generalLanes: options.generalLanes ?? GENERAL_LANES,
      githubLanes: options.githubLanes ?? GITHUB_LANES,
      linkWaitMs: options.linkWaitMs ?? CALL_LINK_WAIT_MS,
      callTimeoutMs: options.callTimeoutMs ?? CALL_TIMEOUT_MS,
      connectTimeoutMs: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
      backoffInitialMs: options.backoffInitialMs ?? BACKOFF_INITIAL_MS,
      backoffMaxMs: options.backoffMaxMs ?? BACKOFF_MAX_MS,
    };
  }

  get url(): string {
    return this.config.url;
  }

  start(): this {
    if (!this.started) {
      this.started = true;
      void this.run(this.generation);
    }
    return this;
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.teardown();
    this.rejectWaiters(DAEMON_UNREACHABLE);
  }

  suspend(): void {
    if (this.stopped || this.suspended) return;
    this.suspended = true;
    this.generation += 1;
    this.teardown();
    this.setStatus({ state: "reconnecting", reason: "suspended while the page is hidden" });
  }

  resume(): void {
    if (this.stopped || !this.suspended) return;
    this.suspended = false;
    if (this.started && !this.refusal) void this.run(this.generation);
  }

  async call(method: string, params?: unknown): Promise<unknown> {
    const link = await this.waitForLink();
    return this.pickLane(method, link).request(method, params);
  }

  subscribe(name: string, handler: (payload: unknown) => void): () => void {
    let set = this.listeners.get(name);
    if (!set) this.listeners.set(name, set = new Set());
    set.add(handler);
    return () => { set!.delete(handler); };
  }

  onStatus(handler: (status: WebDaemonStatus) => void): () => void {
    this.statusListeners.add(handler);
    handler(this.status);
    return () => { this.statusListeners.delete(handler); };
  }

  private async run(generation: number): Promise<void> {
    const current = () => !this.stopped && this.generation === generation;
    let backoff = this.options.backoffInitialMs;
    while (current()) {
      let link: Link;
      try {
        link = await this.connect();
      } catch (error) {
        if (!current()) return;
        if (error instanceof HandshakeRefused) {
          this.refusal = error.envelope;
          this.setStatus({ state: "refused", message: messageOf(error.envelope), cause: refusalCause(error.envelope) });
          this.rejectWaiters(error.envelope);
          return;
        }
        this.setStatus({ state: "reconnecting", reason: errorMessage(error) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, this.options.backoffMaxMs);
        continue;
      }
      if (!current()) { closeAll(link); return; }
      backoff = this.options.backoffInitialMs;
      const lost = new Promise<void>(resolve => {
        for (const socket of allSockets(link)) socket.onClose(resolve);
      });
      this.link = link;
      this.setStatus({ state: "attached" });
      for (const waiter of [...this.waiters]) { this.waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(link); }
      if (this.everAttached) this.reconcile();
      this.everAttached = true;
      await lost;
      if (!current()) return;
      this.teardown();
      this.setStatus({ state: "reconnecting", reason: CONNECTION_LOST });
    }
  }

  private async connect(): Promise<Link> {
    const socket = (delivers: boolean) => new DaemonSocket(
      this.options.socketFactory,
      this.config,
      delivers ? (method, params) => this.deliver(method, params) : () => undefined,
      this.options,
    );
    const events = socket(true);
    await events.open();
    const extras = Array.from({ length: this.options.generalLanes + this.options.githubLanes }, () => socket(false));
    const opened = await Promise.allSettled(extras.map(extra => extra.open()));
    const calls = extras.filter((_, index) => opened[index].status === "fulfilled");
    return layOutLanes(events, calls, this.options.generalLanes);
  }

  private deliver(method: string, params: unknown): void {
    if (method === "stream-lagged") {
      this.reconcile();
      return;
    }
    this.emit(method, params);
  }

  private reconcile(): void {
    this.emit("state-changed", null);
    this.emit("adapters-changed", null);
    this.emit("config/app_preferences_changed", null);
    this.emit("account/changed", null);
    this.emit("sync/changed", null);
    this.emit("stream-lagged", null);
  }

  private emit(name: string, payload: unknown): void {
    for (const handler of [...(this.listeners.get(name) ?? [])]) {
      try { handler(payload); } catch (error) { console.error(`bridge-web: ${name} handler failed`, error); }
    }
  }

  private pickLane(method: string, link: Link): DaemonSocket {
    const lanes = method.startsWith("github/") ? link.github : link.general;
    const start = this.rotation++ % lanes.length;
    for (let offset = 0; offset < lanes.length; offset += 1) {
      const lane = lanes[(start + offset) % lanes.length];
      if (!lane.busy) return lane;
    }
    return lanes[start];
  }

  private waitForLink(): Promise<Link> {
    if (this.refusal) return Promise.reject(this.refusal);
    if (this.link) return Promise.resolve(this.link);
    if (this.stopped) return Promise.reject(DAEMON_UNREACHABLE);
    this.start();
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(DAEMON_UNREACHABLE);
        }, this.options.linkWaitMs),
      };
      this.waiters.add(waiter);
    });
  }

  private rejectWaiters(reason: string): void {
    for (const waiter of [...this.waiters]) { this.waiters.delete(waiter); clearTimeout(waiter.timer); waiter.reject(reason); }
  }

  private teardown(): void {
    const link = this.link;
    this.link = null;
    if (link) closeAll(link);
  }

  private setStatus(status: WebDaemonStatus): void {
    this.status = status;
    for (const handler of [...this.statusListeners]) handler(status);
  }
}

function layOutLanes(events: DaemonSocket, calls: DaemonSocket[], generalLanes: number): Link {
  if (calls.length === 0) return { events, general: [events], github: [events] };
  if (calls.length <= generalLanes) return { events, general: calls, github: calls };
  return { events, general: calls.slice(0, generalLanes), github: calls.slice(generalLanes) };
}

function allSockets(link: Link): DaemonSocket[] {
  return [...new Set([link.events, ...link.general, ...link.github])];
}

function closeAll(link: Link): void {
  for (const socket of allSockets(link)) socket.close();
}

function messageOf(envelope: string): string {
  try {
    const parsed = JSON.parse(envelope) as { message?: unknown };
    if (typeof parsed.message === "string") return parsed.message;
  } catch { }
  return envelope;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export const WEB_DAEMON_STORAGE_KEY = "bridge.webDaemon";
const DAEMON_PARAM = "bridge-daemon";
const TOKEN_PARAM = "bridge-token";

type LocationLike = Pick<Location, "hash" | "pathname" | "search">;
type HistoryLike = Pick<History, "replaceState">;
type StorageLike = Pick<Storage, "getItem" | "setItem">;

function validConfig(value: unknown): WebDaemonConfig | null {
  if (!value || typeof value !== "object") return null;
  const { url, token } = value as { url?: unknown; token?: unknown };
  if (typeof url !== "string" || typeof token !== "string") return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return null;
  } catch { return null; }
  return { url, token };
}

export function readWebDaemonConfig(location: LocationLike, storage: StorageLike, history: HistoryLike): WebDaemonConfig | null {
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
  if (fragment.has(DAEMON_PARAM)) {
    const config = validConfig({ url: fragment.get(DAEMON_PARAM) ?? "", token: fragment.get(TOKEN_PARAM) ?? "" });
    fragment.delete(DAEMON_PARAM);
    fragment.delete(TOKEN_PARAM);
    const rest = fragment.toString();
    history.replaceState(null, "", `${location.pathname}${location.search}${rest ? `#${rest}` : ""}`);
    if (config) {
      try { storage.setItem(WEB_DAEMON_STORAGE_KEY, JSON.stringify(config)); } catch { }
    }
    return config;
  }
  try {
    const stored = storage.getItem(WEB_DAEMON_STORAGE_KEY);
    return stored ? validConfig(JSON.parse(stored)) : null;
  } catch { return null; }
}

export function followPastedLinks(target: Pick<Window, "addEventListener" | "location" | "sessionStorage" | "history">, reload: () => void): void {
  target.addEventListener("hashchange", () => {
    if (!new URLSearchParams(target.location.hash.replace(/^#/, "")).has(DAEMON_PARAM)) return;
    try { readWebDaemonConfig(target.location, target.sessionStorage, target.history); } catch { }
    reload();
  });
}

export function releaseInBackForwardCache(target: Pick<Window, "addEventListener">, client: Pick<WebDaemonClient, "suspend" | "resume">): void {
  target.addEventListener("pagehide", () => client.suspend());
  target.addEventListener("pageshow", event => {
    if ((event as PageTransitionEvent).persisted) client.resume();
  });
}

let active: WebDaemonClient | null | undefined;

export function activeWebDaemon(): WebDaemonClient | null {
  if (active !== undefined) return active;
  if (typeof window === "undefined" || "__TAURI_INTERNALS__" in window || typeof WebSocket === "undefined") return active = null;
  let config: WebDaemonConfig | null = null;
  try {
    followPastedLinks(window, () => window.location.reload());
    config = readWebDaemonConfig(window.location, window.sessionStorage, window.history);
  } catch { config = null; }
  if (!config) return active = null;
  const client = new WebDaemonClient(config).start();
  releaseInBackForwardCache(window, client);
  return active = client;
}

export function setActiveWebDaemon(client: WebDaemonClient | null | undefined): void {
  active = client;
}
