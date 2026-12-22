// A minimal newline-delimited JSON-RPC client for a bench daemon's Unix
// socket, plus helpers to start and stop that daemon. Shared by the seeder and
// the runner.

import { createConnection } from "node:net";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

/** The protocol minor of the checkout this script lives in. A daemon refuses
 *  a client newer than itself and many older ones, so the seeder speaks its
 *  own checkout's version to its own checkout's daemon. */
export function protocolMinor() {
  const generated = join(dirname(fileURLToPath(import.meta.url)), "../../../src/protocol/generated/protocol.ts");
  const match = readFileSync(generated, "utf8").match(/PROTOCOL_VERSION = \{ major: 1, minor: (\d+) \}/);
  if (!match) throw new Error(`no PROTOCOL_VERSION in ${generated}`);
  return Number(match[1]);
}

export class RpcClient {
  constructor(socketPath) {
    this.socket = createConnection(socketPath);
    this.pending = new Map();
    this.listeners = [];
    this.nextId = 1;
    this.chunks = [];
    this.socket.on("data", chunk => this.onData(chunk));
    this.ready = new Promise((resolve, reject) => {
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
    });
  }

  onData(chunk) {
    // Join only at a newline: concatenating per chunk is quadratic in a large frame.
    let start = 0;
    let newline;
    while ((newline = chunk.indexOf(10, start)) >= 0) {
      this.chunks.push(chunk.subarray(start, newline));
      const line = Buffer.concat(this.chunks);
      this.chunks = [];
      start = newline + 1;
      this.deliver(line);
    }
    if (start < chunk.length) this.chunks.push(chunk.subarray(start));
  }

  deliver(line) {
    const message = JSON.parse(line.toString("utf8"));
    if (message.id !== undefined && this.pending.has(message.id)) {
      const { resolve, reject, sentAt } = this.pending.get(message.id);
      this.pending.delete(message.id);
      const timing = { ms: performance.now() - sentAt, bytes: line.length };
      if (message.error) reject(Object.assign(new Error(`${message.error.message}`), { rpc: message.error, timing }));
      else resolve({ result: message.result, timing });
    } else if (message.method) {
      for (const listener of this.listeners) listener(message);
    }
  }

  call(method, params) {
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, sentAt: performance.now() });
      this.socket.write(`${JSON.stringify(frame)}\n`);
    });
  }

  async result(method, params) {
    return (await this.call(method, params)).result;
  }

  close() { this.socket.end(); }
}

export async function connect(dataDir, { minor, name = "chat-switch-bench" } = {}) {
  const tryMinor = async (version) => {
    const client = new RpcClient(join(dataDir, "bridged.sock"));
    await client.ready;
    const authToken = readFileSync(join(dataDir, "daemon.token"), "utf8").trim();
    try {
      await client.call("protocol/handshake", {
        protocolVersion: { major: 1, minor: version },
        client: { name, version: "0" },
        authToken,
      });
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  };
  const requested = minor ?? protocolMinor();
  try {
    return await tryMinor(requested);
  } catch (error) {
    // `run.mjs` from head drives the merge base's daemon too; step down to the
    // daemon's own minor when head bumped the protocol.
    const match = minor === undefined && String(error?.message ?? "").match(/server speaks 1\.(\d+)/);
    if (match && Number(match[1]) < requested) return tryMinor(Number(match[1]));
    throw error;
  }
}

/** The environment a bench daemon runs in: its own HOME, and a PATH holding
 *  only node and the system tools, so it can never reach a real provider CLI,
 *  account or keychain item. */
export function benchEnv(root) {
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home, { recursive: true });
  return {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
  };
}

/** Accepts a connection on its socket: up, whatever protocol it speaks. */
function accepting(socketPath) {
  return new Promise(resolve => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

/** Starts a daemon and waits until it accepts connections. With `handshake`,
 *  also returns a client that has completed the handshake at `minor`. */
export async function startDaemon({ bridged, root, dataDir, listen, allowedOrigin, log, handshake = true, minor }) {
  const args = ["--data-dir", dataDir, "--health-addr", "none"];
  if (listen) args.push("--listen", listen);
  if (allowedOrigin) args.push("--allowed-origin", allowedOrigin);
  const child = spawn(bridged, args, { env: benchEnv(root), stdio: ["ignore", log ?? "ignore", log ?? "ignore"] });
  const socket = join(dataDir, "bridged.sock");
  const started = Date.now();
  while (Date.now() - started < 60_000) {
    if (child.exitCode !== null) throw new Error(`bridged exited with ${child.exitCode}`);
    if (existsSync(socket) && existsSync(join(dataDir, "daemon.token")) && await accepting(socket)) {
      if (!handshake) return { child, client: null };
      try {
        const client = await connect(dataDir, minor === undefined ? {} : { minor });
        return { child, client };
      } catch (error) {
        if (Date.now() - started > 20_000) throw new Error(`handshake refused: ${error.message}`);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL");
  throw new Error("bridged did not come up within 60 s");
}

export async function stopDaemon({ child, client }) {
  try { client?.close(); } catch { /* already closed */ }
  if (child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}
