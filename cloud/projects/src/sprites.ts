import { base64ToBytes } from "./crypto";
import type { NetworkRule } from "./sites";

const API = "https://api.sprites.dev/v1";
const VERSION = "2026-12-01";

/** The computer provider refused or could not be reached. The message is safe to log and never carries a command. */
export class ComputerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`computer ${status} ${code}`);
  }
}

/** The status of an answer that says the provider wants to be paid first. */
export const UNPAID = 402;
/** The status of an answer about a computer the provider does not have. */
export const GONE = 404;
/** How many copies of copies the provider makes in a row. Removing the older ones does not make room. */
export const MAX_DEPTH = 8;
const TOO_DEEP = "max_fork_depth";

/** Whether a saved computer can never be copied again: it is gone, or too many copies deep. */
export const cannotCopy = (error: unknown): boolean => error instanceof ComputerError && (error.status === GONE || error.code === TOO_DEEP);

export interface Output {
  code: number;
  out: string;
  err: string;
}

export interface ExecOptions {
  env?: Record<string, string>;
  dir?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

/** What every project's computers get. Memory and processors are billed by use, so these are ceilings. */
const SIZE = { max_cpus: 8, max_ram_gb: 16, max_disk_gb: 100 };
const SPEND_LIMIT_CENTS = 2_000;
export const AWAKE_MS = 60 * 60_000;

const text = (encoded: string | undefined) => new TextDecoder().decode(base64ToBytes(encoded ?? ""));

export class Sprites {
  constructor(
    private readonly token: string,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async call(method: string, path: string, body?: unknown, timeoutMs = 60_000): Promise<Response> {
    let response: Response;
    try {
      response = await this.send(`${API}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, "sprites-api-version": VERSION, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ComputerError(0, "unreachable");
    }
    if (response.ok) return response;
    const answer = await response.json<{ code?: unknown; error?: unknown }>().catch(() => null);
    const inner = answer?.error as { code?: unknown; details?: { setting?: unknown } } | null | undefined;
    const code = [inner?.details?.setting, inner?.code, answer?.code, answer?.error].find((value): value is string => typeof value === "string" && /^[a-z0-9_ .-]{1,60}$/i.test(value));
    throw new ComputerError(response.status, code ?? "refused");
  }

  /** Does something that may already be done: a step that is tried again starts over. */
  private async once(done: number, action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      if (!(error instanceof ComputerError && error.status === done)) throw error;
    }
  }

  async create(name: string): Promise<void> {
    await this.once(409, () => this.call("POST", "/sprites", { name, labels: ["bridge-projects"], config: SIZE }));
    await this.limitSpend(name);
  }

  /** A copy of a saved computer. A copy keeps the network rules but not the spending limit. */
  async fork(from: string, checkpoint: string, name: string): Promise<void> {
    await this.call("POST", `/sprites/${from}/fork`, { id: checkpoint, new_sprite_name: name });
    await this.limitSpend(name);
  }

  private async limitSpend(name: string): Promise<void> {
    await this.call("PUT", `/sprites/${name}`, { spend_limit: { amount_cents: SPEND_LIMIT_CENTS } });
  }

  async checkpoint(name: string, id: string): Promise<void> {
    await this.once(409, () => this.call("POST", `/sprites/${name}/checkpoint`, { id }, 300_000));
  }

  async setNetwork(name: string, rules: NetworkRule[]): Promise<void> {
    await this.call("POST", `/sprites/${name}/policy/network`, { rules });
  }

  /** For the longest time the provider takes at once: ask again before it is over. */
  async keepAwake(name: string): Promise<void> {
    await this.call("POST", `/sprites/${name}/keep-awake`, { duration_ms: AWAKE_MS });
  }

  async rest(name: string): Promise<void> {
    await this.call("DELETE", `/sprites/${name}/keep-awake`).catch(() => undefined);
  }

  /** Turns a computer off. Its disk stays, and what was only in memory is gone. */
  async stop(name: string): Promise<void> {
    await this.rest(name);
    await this.call("POST", `/sprites/${name}/stop`, { cold: true }).catch(() => undefined);
  }

  async remove(name: string): Promise<void> {
    await this.once(GONE, () => this.call("DELETE", `/sprites/${name}`));
  }

  /** Runs a shell command and waits for it. Anything secret goes in `env`, never in the command. */
  async run(name: string, command: string, { env, dir, timeoutMs = 60_000, maxBytes }: ExecOptions = {}): Promise<Output> {
    const response = await this.call(
      "POST",
      `/sprites/${name}/exec`,
      { command, env, dir, timeout_ms: timeoutMs, max_output_bytes: maxBytes, output_encoding: "base64", stream: false },
      timeoutMs + 30_000,
    );
    const last = (await response.text().catch(() => "")).trimEnd().split("\n").at(-1) ?? "";
    let result: { type?: string; exit_status?: number; stdout?: string; stderr?: string; error?: { code?: string } };
    try {
      result = JSON.parse(last) as typeof result;
    } catch {
      throw new ComputerError(0, "no_answer");
    }
    if (result.type !== "exec" || typeof result.exit_status !== "number") throw new ComputerError(0, /^[a-z_]{1,40}$/.exec(result.error?.code ?? "")?.[0] ?? "interrupted");
    return { code: result.exit_status, out: text(result.stdout), err: text(result.stderr) };
  }
}
