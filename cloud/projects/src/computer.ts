import bridge from "./computer/bridge.py.txt";
import prepare from "./computer/prepare.sh.txt";
import { base64ToBytes, textToBase64 } from "./crypto";
import type { Agents } from "./agents";
import type { ChangedFile } from "./pull-request";
import { shellExports } from "./setup";
import type { KeyValues } from "./redact";
import { ComputerError, type ExecOptions, type Output, type Sprites } from "./sprites";
import { PROTOCOL_VERSION } from "../../../src/protocol/generated/protocol";
import type { AgentId } from "../../../shared/cloud-projects/agents";
import type { ComputerSpecs } from "../../../shared/cloud-projects/setup-progress";
import type { Setup } from "../../../shared/cloud-projects/view";

export type Request =
  | { id: string; kind: "key" | "site"; name: string; why: string; optional?: boolean }
  | { id: string; kind: "step"; step: string; words: string }
  | { id: string; kind: "setup"; setup: unknown }
  | { id: string; kind: "pr"; title: string; body: string; media: { path: string; name: string; of?: string | null; hidden?: boolean }[] }
  | { id: string; kind: "unreadable" };

/** How the install script of a setup went. */
export interface Built {
  code: number;
  seconds: number;
  tail: string;
}

export interface Look {
  offset: number;
  /** What happened since `offset`, in Bridge's own events: one JSON object each. */
  lines: string[];
  outbox: Request[];
  /** Set once the agent's turn is over and nothing it asked for is left to handle. */
  exit: number | null;
  stderr: string;
  alive: boolean;
  /** Whether the agent got what this turn is about. */
  heard: boolean;
  /** Codex's sign-in, when Codex renewed it in this turn. */
  codex: string | null;
}

const SETTINGS = JSON.stringify({ includeCoAuthoredBy: false, attribution: { commit: "", pr: "" } });

const mark = (text: string) => [...text].reduce((sum, char) => Math.imul(sum ^ char.charCodeAt(0), 16777619), 2166136261) >>> 0;
/** Tells one version of the program on a computer from another. */
export const PROGRAM = mark(bridge);
/** The Bridge server that runs the agents on a computer: the one this Worker was written with. */
interface Server {
  url: string;
  protocol: { major: number; minor: number };
}
const RELEASED = "https://github.com/Atharva-Kanherkar/bridge-harness/releases/download/server";
export const serverFor = (archive: string | undefined): Server => ({
  url: archive ?? `${RELEASED}/bridge-server-${PROTOCOL_VERSION.major}.${PROTOCOL_VERSION.minor}-linux-`,
  protocol: PROTOCOL_VERSION,
});
/** What a computer has to reach to get it, where that is not the released one: GitHub is open for reading anyway. */
export const serverSites = (archive: string | undefined): string[] => (archive === undefined ? [] : [new URL(archive).hostname]);
/** Tells one version of the plain computer every project starts from, from another. */
export const plainVersion = (server: Server) => mark(prepare + server.url).toString(16);

/** The provider takes at most 64 variables of 8 KB each. */
const PIECE = 7_500;
const MAX_PIECES = 60;

/**
 * Content for a command, as numbered variables. It is the one way in that
 * reaches a folder kept in memory, and it is never part of a command line.
 */
function pieces(content: string): Record<string, string> {
  const encoded = textToBase64(content);
  const count = Math.ceil(encoded.length / PIECE);
  if (count > MAX_PIECES) throw new ComputerError(413, "too_large");
  return Object.fromEntries(Array.from({ length: count }, (_, at) => [`BRIDGE_PUT_${at}`, encoded.slice(at * PIECE, (at + 1) * PIECE)]));
}

export interface Checkout {
  repo: string;
  token: string;
  sha: string;
  branch: string;
  author: { name: string; email: string };
  main: string;
  shallow: boolean;
}

/** How one turn runs. The agent that starts fresh knows nothing of the turns before. */
export interface TurnOptions {
  server: Server;
  harness: AgentId;
  model: string | null;
  effort: string | null;
  fresh: boolean;
}

/** A computer, by what Bridge does with it. */
export class Computer {
  constructor(
    private readonly sprites: Sprites,
    readonly name: string,
  ) {}

  private async must(command: string, options?: ExecOptions): Promise<Output> {
    const output = await this.sprites.run(this.name, command, options);
    if (output.code !== 0) throw new ComputerError(0, `exit_${output.code}`);
    return output;
  }

  private put(files: Record<string, { text: string; mode?: string }>): Promise<Output> {
    return this.must("bridge _put", { env: pieces(JSON.stringify(files)) });
  }

  /** Puts this version of Bridge's own program on the computer, also under an agent that is working. */
  async install(): Promise<void> {
    await this.must(
      'at=0; while eval "piece=\\$BRIDGE_PUT_$at"; [ -n "$piece" ]; do printf %s "$piece"; at=$((at+1)); done | base64 -d > /tmp/bridge-program && sudo install -m 755 /tmp/bridge-program /usr/local/bin/bridge && rm /tmp/bridge-program',
      { env: pieces(bridge) },
    );
  }

  async startPreparing(server: Server): Promise<void> {
    await this.install();
    await this.put({ "~/.bridge/prepare.sh": { text: prepare }, "~/.bridge/server.json": { text: JSON.stringify(server) } });
    await this.background("bash ~/.bridge/prepare.sh > ~/.bridge/prepare.log 2>&1; echo $? > ~/.bridge/prepared");
  }

  private async background(command: string): Promise<void> {
    await this.must('setsid nohup bash -lc "$JOB" >/dev/null 2>&1 & sleep 0.2', { env: { JOB: command } });
  }

  /** Null while it is still going, then whether it worked, with the end of its log. */
  async prepared(): Promise<{ ok: boolean; tail: string } | null> {
    const { out } = await this.must('cat ~/.bridge/prepared 2>/dev/null || true; echo "--"; tail -c 1500 ~/.bridge/prepare.log 2>/dev/null || true');
    const [code = "", tail = ""] = out.split(/--\n([\s\S]*)/);
    return code.trim() === "" ? null : { ok: code.trim() === "0", tail };
  }

  /**
   * Puts the repository at `sha` in ~/project. The token is in this one
   * command's environment and in nothing Git writes down.
   */
  async checkout({ repo, token, sha, branch, author, main, shallow }: Checkout): Promise<void> {
    const command = `set -e
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $T" GIT_TERMINAL_PROMPT=0
mkdir -p ~/project ~/.claude ~/.bridge
cd ~/project
if [ ! -d .git ]; then
  git init -q -b bridge-start
  git remote add origin "https://github.com/$R.git"
fi
git fetch -q --tags ${shallow ? "--depth 50" : ""} origin "$S" "+refs/heads/$D:refs/remotes/origin/$D"
git reset -q --hard
git clean -fdq
git switch -q -C "$BR" "$S"
git config user.name "$N"
git config user.email "$E"
[ -f ~/.claude/settings.json ] || printf %s "$C" > ~/.claude/settings.json`;
    const env = { T: btoa(`x-access-token:${token}`), R: repo, S: sha, D: main, BR: branch, N: author.name, E: author.email, C: SETTINGS };
    const output = await this.sprites.run(this.name, command, { env, timeoutMs: 600_000 });
    if (output.code !== 0) throw new ComputerError(0, "checkout_failed");
  }

  /** What the computer is, or null when it does not say. */
  async specs(): Promise<ComputerSpecs | null> {
    const { out } = await this.must(`. /etc/os-release; echo "$NAME $VERSION_ID|$(nproc)|$(awk '/^MemTotal/ { printf "%.0f", $2 / 1048576 }' /proc/meminfo)|$(df -BG --output=size / | tail -1 | tr -dc 0-9)"`);
    const [system = "", ...sizes] = out.trim().split("|");
    const [cpus = 0, memoryGb = 0, diskGb = 0] = sizes.map(Number);
    return system && cpus > 0 && memoryGb > 0 && diskGb > 0 ? { system, cpus, memoryGb, diskGb } : null;
  }

  /** The keys. For a computer an agent works on also the sign-ins of the person's agents, and the memory and rules the chat took along. In memory only. */
  async giveKeys(keys: KeyValues, agent: { agents: Agents; pack: string } | null): Promise<void> {
    const more = agent && { agents: agent.agents, pack: JSON.parse(agent.pack) as unknown };
    await this.must("bridge _keys", { env: pieces(JSON.stringify({ shell: shellExports(keys), ...more })) });
  }

  async giveSetup(setup: Setup): Promise<void> {
    await this.put({ "~/.bridge/setup.json": { text: JSON.stringify(setup) } });
  }

  async startTurn(prompt: string, options: TurnOptions, seconds: number): Promise<void> {
    await this.put({ "~/.bridge/turn/prompt": { text: prompt }, "~/.bridge/turn/ask.json": { text: JSON.stringify(options) } });
    await this.must(`bridge _turn ${seconds}`);
  }

  async stopTurn(): Promise<void> {
    await this.must("bridge _stop");
  }

  async startBuild(): Promise<void> {
    await this.must("rm -f ~/.bridge/build.json");
    await this.background("bridge _build");
  }

  /** Null while the install script still runs. */
  async built(): Promise<Built | null> {
    return JSON.parse((await this.must("bridge _built")).out) as Built | null;
  }

  async look(offset: number): Promise<Look> {
    const { out } = await this.must(`bridge _poll ${offset}`, { maxBytes: 8_000_000 });
    return JSON.parse(out) as Look;
  }

  async answer(id: string, reply?: { ok: boolean; message: string }): Promise<void> {
    await this.must('bridge _reply "$ID"', { env: { ID: id, ...(reply ? { BRIDGE_REPLY: JSON.stringify({ ...reply, message: reply.message.slice(0, 1_500) }) } : {}) } });
  }

  async changes(base: string): Promise<{ files: ChangedFile[] } | { problem: string }> {
    const { out } = await this.must(`cd ~/project && bridge _pack ${base}`, { maxBytes: 10_000_000, timeoutMs: 120_000 });
    return JSON.parse(out) as { files: ChangedFile[] } | { problem: string };
  }

  async media(path: string): Promise<Uint8Array> {
    const { out } = await this.must('bridge _media "$F" | base64 -w0', { env: { F: path }, maxBytes: 10_000_000 });
    return base64ToBytes(out.trim());
  }
}
