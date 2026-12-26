import bridge from "./computer/bridge.py.txt";
import prepare from "./computer/prepare.sh.txt";
import { base64ToBytes, textToBase64 } from "./crypto";
import type { ChangedFile } from "./pull-request";
import { dotenv, shellExports, type Recipe } from "./recipe";
import type { KeyValues } from "./redact";
import { ComputerError, type ExecOptions, type Output, type Sprites } from "./sprites";

export type Request =
  | { id: string; kind: "key" | "site"; name: string; why: string }
  | { id: string; kind: "question"; why: string }
  | { id: string; kind: "recipe"; recipe: unknown }
  | { id: string; kind: "pr"; title: string; body: string; media: { path: string; name: string; of?: string | null; hidden?: boolean }[] }
  | { id: string; kind: "unreadable" };

export interface Step {
  part: "install" | "services" | "tests" | "proof";
  at: number;
  name: string;
  running?: boolean;
  code?: number;
  seconds?: number;
  tail?: string;
}

export interface Look {
  offset: number;
  /** What the agent wrote since `offset`, in its own format: one JSON object each. */
  lines: string[];
  outbox: Request[];
  /** Set once the agent's turn is over and nothing it asked for is left to handle. */
  exit: number | null;
  stderr: string;
  alive: boolean;
  steps: { steps: Step[]; finished: boolean } | null;
}

const LOGIN_LINK = /^https:\/\/(claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)\/\S+$/;
const LOGIN_CODE = /^[A-Za-z0-9_#.~-]{10,400}$/;
const SETTINGS = JSON.stringify({ includeCoAuthoredBy: false, attribution: { commit: "", pr: "" } });

/** Tells one version of the program on the computer from another. */
export const PROGRAM = [...bridge].reduce((sum, char) => Math.imul(sum ^ char.charCodeAt(0), 16777619), 2166136261);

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

/** How one turn of the agent runs. */
export interface TurnOptions {
  session: string | null;
  model: string | null;
  effort: string | null;
}

/** One of a project's computers, by what Bridge does with it. */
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

  async startPreparing(): Promise<void> {
    await this.install();
    await this.put({ "~/.bridge/prepare.sh": { text: prepare } });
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
  async checkout(repo: string, token: string, sha: string, branch: string, author: { name: string; email: string }, main: string, shallow: boolean): Promise<void> {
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

  async startSignIn(): Promise<string> {
    const { out } = await this.sprites.run(
      this.name,
      'tmux kill-session -t login 2>/dev/null; tmux new-session -d -x 1500 -y 50 -s login "BROWSER=/bin/true claude auth login --claudeai"; for i in $(seq 40); do sleep 0.5; tmux capture-pane -p -J -t login | grep -oE "https://[^ ]+" | head -1 | grep . && break; done',
      { timeoutMs: 40_000 },
    );
    const link = out.trim();
    if (!LOGIN_LINK.test(link)) throw new ComputerError(0, "no_sign_in_link");
    return link;
  }

  async finishSignIn(code: string): Promise<boolean> {
    if (!LOGIN_CODE.test(code)) return false;
    const { out } = await this.sprites.run(
      this.name,
      'tmux send-keys -l -t login "$CODE"; sleep 0.5; tmux send-keys -t login Enter; for i in $(seq 15); do sleep 1; claude auth status 2>/dev/null | grep -q \'"loggedIn": true\' && echo yes && break; done; tmux kill-session -t login 2>/dev/null',
      { env: { CODE: code }, timeoutMs: 45_000 },
    );
    return out.includes("yes");
  }

  async signedIn(): Promise<boolean> {
    return (await this.sprites.run(this.name, "claude auth status")).out.includes('"loggedIn": true');
  }

  /** The keys, in memory only, and the project's key files pointing at them. */
  async giveKeys(keys: KeyValues, recipe: Recipe | null): Promise<void> {
    const all = Object.fromEntries(keys);
    const files = (recipe?.keyFiles ?? []).map(file => {
      const values = Object.fromEntries(Object.entries(file.keys).flatMap(([name, key]) => (keys.has(key) ? [[name, keys.get(key) ?? ""]] : [])));
      return { path: file.path, text: `${file.text}${file.text && !file.text.endsWith("\n") ? "\n" : ""}${dotenv(values)}` };
    });
    await this.must("bridge _keys", { env: pieces(JSON.stringify({ env: dotenv(all), shell: shellExports(all), files })) });
  }

  async giveRecipe(recipe: Recipe): Promise<void> {
    await this.put({ "~/.bridge/recipe.json": { text: JSON.stringify(recipe, null, 2) } });
  }

  async startTurn(prompt: string, { session, model, effort }: TurnOptions, seconds: number): Promise<void> {
    await this.put({ "~/.bridge/turn/prompt": { text: prompt } });
    await this.must('bridge _turn "$SECONDS_LEFT" "$SESSION" "$MODEL" "$EFFORT"', { env: { SECONDS_LEFT: String(seconds), SESSION: session ?? "-", MODEL: model ?? "-", EFFORT: effort ?? "-" } });
  }

  /** Puts the open branch's unfinished work aside. */
  async leaveBranch(): Promise<void> {
    await this.must("bridge _leave");
  }

  async openBranch(branch: string): Promise<void> {
    await this.must('bridge _back "$BRANCH"', { env: { BRANCH: branch } });
  }

  async stopTurn(): Promise<void> {
    await this.must("bridge _stop");
  }

  async startSteps(parts: Step["part"][]): Promise<void> {
    await this.must("rm -f ~/.bridge/steps.json");
    await this.background(`bridge _steps ${parts.join(" ")}`);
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
