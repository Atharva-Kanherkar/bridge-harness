import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from "jose";
import { vi } from "vitest";
import { resetAuthCache } from "../../src/auth";
import { base64ToBytes, bytesToBase64, textToBase64 } from "../src/crypto";
import type { ChangedFile } from "../src/pull-request";
import type { Agents } from "../src/agents";
import type { Built, TurnOptions } from "../src/computer";
import type { NetworkRule } from "../src/sites";
import type { SetupProgress } from "../../../shared/cloud-projects/setup-progress";
import type { ChatView, HomeView, ProjectView, Setup } from "../../../shared/cloud-projects/view";

const CLIENT = "client_projects_test";
const ISSUER = `https://api.workos.com/user_management/${CLIENT}`;
export const REPO = { id: 71, full_name: "octo/shop", private: true, archived: false, default_branch: "main", size: 900, permissions: { push: true } };
export const BASE_SHA = "a".repeat(40);
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** What the agent does in one turn. */
export interface Turn {
  lines?: Record<string, unknown>[];
  outbox?: Record<string, unknown>[];
  exit?: number;
  stderr?: string;
  /** What Codex made of its sign-in. */
  codex?: string;
}

interface Machine {
  /** The saved computer it is a copy of. */
  from: string | null;
  /** How many copies in a row led to it. */
  depth: number;
  rules: NetworkRule[];
  shell: string;
  agents: Agents | null;
  pack: unknown;
  setup: Setup | null;
  checkouts: string[];
}

interface Doing {
  turn: Turn | null;
  handled: Set<string>;
  built: Built | null;
}

/** Any answer, by the fields the tests read from it. */
type Answered = HomeView & Omit<ProjectView, "build"> & ChatView & { url: string; code: string; id: string; error: string; removed: boolean };

const decode = (given: Record<string, string>) => {
  let text = "";
  for (let at = 0; given[`BRIDGE_PUT_${at}`]; at++) text += given[`BRIDGE_PUT_${at}`];
  return new TextDecoder().decode(base64ToBytes(text));
};

/** Stands in for WorkOS, GitHub and the computer provider, and records what each was told. */
export class World {
  readonly machines = new Map<string, Machine>();
  readonly github: { method: string; path: string; token: string | null; body: Record<string, unknown> | null }[] = [];
  readonly prompts: string[] = [];
  /** How each turn was started. */
  readonly asks: TurnOptions[] = [];
  readonly replies: Record<string, { ok: boolean; message: string }> = {};
  /** Every exec command, to prove that no secret is ever part of one. */
  readonly commands: string[] = [];
  turns: Turn[] = [];
  private readonly chats = new Set<number>();
  /** The provider gives no name twice, also not after a removal. */
  private readonly taken = new Set<string>();
  changes: { files: ChangedFile[] } | { problem: string } = { files: [] };
  /** How the next builds go. After these, every build works. */
  builds: Built[] = [];
  /** The newest commit of the default branch. */
  newest = BASE_SHA;
  repos: unknown[] = [REPO];
  /** The computer provider wants to be paid first. */
  unpaid = false;
  /** Answers the next computer calls with this status. */
  failing = 0;
  private readonly state = new Map<string, Doing>();
  private key!: { privateKey: CryptoKey; jwk: Record<string, unknown> };
  private pem = "";

  async install(): Promise<this> {
    resetAuthCache();
    const pair = await generateKeyPair("RS256", { extractable: true });
    this.key = { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" } };
    this.pem = pkcs1(await exportPKCS8((await generateKeyPair("RS256", { extractable: true })).privateKey));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => this.serve(new Request(input, init)));
    return this;
  }

  private async serve(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === "api.workos.com") {
      return Response.json(url.pathname.includes("/jwks/") ? { keys: [this.key.jwk] } : { issuer: ISSUER });
    }
    const text = await request.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    if (url.hostname === "api.sprites.dev") return this.computer(request.method, url.pathname.replace("/v1/sprites", ""), body);
    if (url.hostname === "github.com") return Response.json({ access_token: "gho-not-a-real-token" });
    if (url.hostname === "api.github.com") return this.onGitHub(request, `${url.pathname}${url.search}`, body);
    throw new Error(`unexpected request to ${url.hostname}`);
  }

  private onGitHub(request: Request, path: string, body: Record<string, unknown> | null): Response {
    const { method } = request;
    this.github.push({ method, path, token: request.headers.get("authorization"), body });
    const sha = () => Response.json({ sha: this.github.length.toString(16).padStart(40, "0") }, { status: 201 });
    if (path.endsWith("/conversions")) return Response.json({ id: 9, slug: "test-bot", client_id: "Iv1.test", client_secret: "not-a-real-secret", pem: this.pem }, { status: 201 });
    if (path === "/user") return Response.json({ login: "octocat" });
    if (path.startsWith("/user/installations?")) return Response.json({ installations: this.repos.length > 0 ? [{ id: 5 }] : [] });
    if (path.startsWith("/user/installations/5/repositories")) return Response.json({ repositories: this.repos });
    if (path.startsWith("/app/installations/5/access_tokens")) return Response.json({ token: `ghs-${JSON.stringify(body?.permissions).includes("write") ? "write" : "read"}` }, { status: 201 });
    if (path.startsWith("/installation/repositories")) return Response.json({ repositories: this.repos });
    const [, named, about] = /^\/repos\/([^/]+\/[^/]+)(?:\/(installation|collaborators\/octocat\/permission))?$/.exec(path) ?? [];
    if (method === "GET" && named) {
      const repo = (this.repos as (typeof REPO)[]).find(entry => entry.full_name === named.toLowerCase());
      if (!repo) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json(about === "installation" ? { id: 5 } : about ? { permission: repo.permissions.push ? "write" : "read" } : repo);
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (path.includes("/git/ref/heads/")) return Response.json({ object: { sha: this.newest } });
    if (method === "GET" && path.includes("/git/commits/")) return Response.json({ tree: { sha: "b".repeat(40) } });
    if (method === "PATCH" && path.includes("/git/refs/heads/")) return body?.force === false ? sha() : Response.json({ message: "Reference does not exist" }, { status: 422 });
    if (path.endsWith("/pulls") || /\/pulls\/\d+$/.test(path)) return Response.json({ number: 12, html_url: "https://github.com/octo/shop/pull/12" });
    return sha();
  }

  private computer(method: string, path: string, body: Record<string, unknown> | null): Response {
    if (this.unpaid && method === "POST") return Response.json({ code: "payment_method_required" }, { status: 402 });
    if (this.failing > 0) {
      this.failing--;
      return Response.json({ code: "busy" }, { status: 503 });
    }
    const [, name = "", ...rest] = path.split("/");
    const action = rest.join("/");
    if (method === "POST" && !name) {
      this.make(String(body?.name));
      return Response.json({}, { status: 201 });
    }
    const machine = this.machines.get(name);
    if (!machine) return Response.json({ code: "not_found" }, { status: 404 });
    if (action === "keep-awake" && Number(body?.duration_ms) > 3_600_000) return Response.json({ code: "invalid_duration" }, { status: 400 });
    if (action === "fork") {
      const copy = String(body?.new_sprite_name);
      if (this.taken.has(copy)) return Response.json({ code: "name_taken" }, { status: 409 });
      if (machine.depth >= 8) {
        const details = { limit: 8, setting: "max_fork_depth", child_fork_depth: machine.depth + 1 };
        return Response.json({ error: { code: "org_limit_exceeded", message: "Org limit exceeded.", details } }, { status: 429 });
      }
      this.taken.add(copy);
      this.make(copy, name);
      return Response.json({}, { status: 201 });
    }
    if (method === "DELETE" && !action) this.machines.delete(name);
    if (action === "policy/network") machine.rules = body?.rules as NetworkRule[];
    if (action !== "exec") return Response.json({});
    const { command, env: given = {} } = body as { command: string; env?: Record<string, string> };
    this.commands.push(command);
    if (Object.keys(given).length > 64 || Object.values(given).some(value => value.length > 7_900)) return new Response(`${JSON.stringify({ type: "error", error: { code: "invalid_env" } })}\n`);
    const { code = 0, out = "" } = this.exec(name, machine, command, given);
    return new Response(`${JSON.stringify({ type: "exec", exit_status: code, stdout: textToBase64(out), stderr: "" })}\n`);
  }

  private make(name: string, from: string | null = null): void {
    this.machines.set(name, { from, depth: from ? (this.machines.get(from)?.depth ?? 0) + 1 : 0, rules: [], shell: "", agents: null, pack: null, setup: null, checkouts: [] });
    this.state.set(name, { turn: null, handled: new Set(), built: null });
  }

  private exec(name: string, machine: Machine, command: string, given: Record<string, string>): { code?: number; out?: string } {
    const state = this.state.get(name);
    if (!state) return { code: 1 };
    if (command.startsWith("cat ~/.bridge/prepared")) return { out: "0\n--\n" };
    if (command.includes("/etc/os-release")) return { out: "Ubuntu 26.04|8|16|99\n" };
    if (command.includes("git fetch")) machine.checkouts.push(given.BR ?? "");
    if (command === "bridge _keys") {
      Object.assign(machine, JSON.parse(decode(given)));
    }
    if (command === "bridge _put") {
      for (const [path, { text }] of Object.entries(JSON.parse(decode(given)) as Record<string, { text: string }>)) {
        if (path.endsWith("/prompt")) this.prompts.push(text);
        if (path.endsWith("/ask.json")) this.asks.push(JSON.parse(text) as TurnOptions);
        if (path.endsWith("/setup.json")) machine.setup = JSON.parse(text) as Setup;
      }
    }
    if (given.JOB === "bridge _build") state.built = this.builds.shift() ?? { code: 0, seconds: 40, tail: "" };
    if (command === "bridge _built") return { out: JSON.stringify(state.built) };
    if (command.startsWith("bridge _turn")) {
      state.turn = this.turns.shift() ?? { exit: 0 };
      state.handled.clear();
    }
    if (command.startsWith("bridge _poll")) return { out: JSON.stringify(this.look(state)) };
    if (command.startsWith("bridge _reply")) {
      state.handled.add(given.ID ?? "");
      if (given.BRIDGE_REPLY) this.replies[given.ID ?? ""] = JSON.parse(given.BRIDGE_REPLY) as { ok: boolean; message: string };
    }
    if (command.includes("bridge _pack")) return { out: JSON.stringify(this.changes) };
    if (command.startsWith("bridge _media")) return { out: bytesToBase64(PNG) };
    return {};
  }

  private look(state: Doing): unknown {
    const outbox = (state.turn?.outbox ?? []).filter(request => !state.handled.has(String(request.id)));
    const lines = state.handled.has("seen") ? [] : (state.turn?.lines ?? []).map(line => JSON.stringify(line));
    state.handled.add("seen");
    const exit = outbox.length === 0 ? (state.turn?.exit ?? 0) : null;
    return { offset: 1, lines, outbox, exit, stderr: state.turn?.stderr ?? "", alive: exit === null, heard: true, codex: state.turn?.codex ?? null };
  }

  // What a person's app does.

  async token(sub: string, clientId = CLIENT): Promise<string> {
    return new SignJWT({ client_id: clientId, sid: "session_1" }).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISSUER).setSubject(sub).setIssuedAt().setExpirationTime("5m").sign(this.key.privateKey);
  }

  async call<T = Answered>(method: string, path: string, body?: unknown, sub = "user_owner"): Promise<{ status: number; body: T }> {
    const response = await exports.default.fetch(`https://projects.test${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.token(sub)}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json<T>() };
  }

  browse(url: string, init?: RequestInit): Promise<Response> {
    return exports.default.fetch(url, { redirect: "manual", ...init });
  }

  /** Connects GitHub the way a person does, creating the bot first when there is none. */
  async connect(sub = "user_owner"): Promise<void> {
    const { body } = await this.call("POST", "/v1/github/connect", {}, sub);
    const state = new URL(body.url).searchParams.get("state") ?? "";
    if (body.url.includes("/github/create")) await this.browse(`https://projects.test/github/created?code=manifest-code&state=${state}`);
    const page = await this.browse(`https://projects.test/github/callback?code=oauth-code&installation_id=5&state=${state}`);
    if (!(await page.text()).includes(body.code)) throw new Error("the page does not show the code");
    await this.browse("https://projects.test/github/confirm", { method: "POST", body: new URLSearchParams({ state }) });
  }

  /** Lets everything that happens on its own happen, until `rests` says so. */
  private async until(rests: () => Promise<boolean>): Promise<void> {
    for (let round = 0; round < 400; round++) {
      const { projects } = (await this.call<HomeView>("GET", "/v1/home")).body;
      await runDurableObjectAlarm(env.OPERATOR.getByName("operator"));
      for (const { id } of projects) await runDurableObjectAlarm(env.PROJECT.getByName(id));
      for (const chat of this.chats) await runDurableObjectAlarm(this.chatObject(chat));
      if (await rests()) return;
    }
    throw new Error("it never came to rest");
  }

  chatObject(chat: number) {
    return env.CHAT.getByName(`user_owner/${chatId(chat)}`);
  }

  /** Until a chat waits for the person. */
  async settle(chat: number): Promise<ChatView> {
    await this.until(async () => ["signin", "waiting", "ready"].includes((await this.chat(chat)).phase));
    return this.chat(chat);
  }

  /** Until a project's build is over. */
  async built(id: string): Promise<ProjectView> {
    await this.until(async () => (await this.project(id)).build?.state !== "building");
    return this.project(id);
  }

  async project(id: string): Promise<ProjectView> {
    return (await this.call<ProjectView>("GET", `/v1/projects/${id}`)).body;
  }

  /** Writes in a chat of `octo/shop`. */
  async say(chat: number, text: string, more: Record<string, unknown> = {}): Promise<{ status: number; body: Answered }> {
    this.chats.add(chat);
    return this.call("POST", `/v1/chats/${chatId(chat)}`, { repo: REPO.full_name, message: crypto.randomUUID(), text, harness: "claude", pack: PACK, ...more });
  }

  async chat(chat: number, after = 0): Promise<ChatView> {
    return (await this.call<ChatView>("GET", `/v1/chats/${chatId(chat)}?after=${after}`)).body;
  }

  /** What a chat shows, in short: texts, commands with how they ended, and how each turn ended. */
  async shown(chat: number): Promise<string[]> {
    return (await this.chat(chat)).lines.flatMap(({ line }) => {
      const { events = [] } = JSON.parse(line) as { events?: { kind: string; status: string; text: string; title: string; data?: { cloudSetup?: SetupProgress } }[] };
      return events.filter(({ data }) => !data?.cloudSetup).map(({ kind, status, text, title }) => {
        if (kind === "turn.completed") return `= ${status}`;
        if (kind === "error") return `! ${text}`;
        return kind === "command.started" ? `$ ${title}` : kind === "command.completed" ? `> ${status === "failed" ? "failed: " : ""}${text}` : text;
      });
    });
  }

  /** How a chat shows its setup, one entry for each time it changed. */
  async progress(chat: number): Promise<SetupProgress[]> {
    return (await this.chat(chat)).lines.flatMap(({ line }) => {
      const { events = [] } = JSON.parse(line) as { events?: { data?: { cloudSetup?: SetupProgress } }[] };
      return events.flatMap(({ data }) => data?.cloudSetup ?? []);
    });
  }

  /** What a person does about a chat. */
  act(chat: number, action: string, body: unknown = {}): Promise<{ status: number; body: Answered }> {
    return this.call("POST", `/v1/chats/${chatId(chat)}/${action}`, body);
  }

  signIn(agent = "claude", way = "plan", values: Record<string, unknown> = { token: CLAUDE }, sub = "user_owner"): Promise<{ status: number; body: Answered }> {
    return this.call("POST", `/v1/agents/${agent}`, { way, values }, sub);
  }

  /** A chat with one message, waiting for the sign-in to Claude. Gives the project's id. */
  async start(text = "Hello"): Promise<string> {
    await this.connect();
    await this.say(1, text);
    await this.settle(1);
    return (await this.call("GET", "/v1/home")).body.projects[0]?.id ?? "";
  }

  /** A project with one key and a setup that was built. Chat 1 made it, and the person is signed in. */
  async ready(): Promise<string> {
    const id = await this.start("Set up your environment for this repo.");
    await this.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    this.turns = [{ outbox: [{ id: "1-a", kind: "setup", setup: SETUP }] }];
    await this.signIn();
    await this.settle(1);
    return id;
  }

  /** The computer whose name starts so. */
  machine(start: string): Machine & { name: string } {
    const found = [...this.machines].findLast(([name]) => name.startsWith(start));
    if (!found) throw new Error(`no computer called ${start}`);
    return { name: found[0], ...found[1] };
  }
}

export const chatId = (at: number) => `00000000-0000-4000-8000-${String(at).padStart(12, "0")}`;

/** Shaped like what Claude's program prints, and good for nothing. */
export const CLAUDE = `sk-ant-${"oat01"}-not-a-real-token-only-for-tests`;

export const PACK = { memories: [{ body: "Prices are in cents" }], rules: [], team: [] };

export const SETUP: Setup = {
  install: "make deps",
  start: "make database",
  terminals: [{ name: "web", command: "make serve" }],
  notes: "Open port 3000.",
};

/** GitHub's own key format, from the one Web Crypto exports: the same key without its prefix. */
export function pkcs1(pem: string): string {
  const der = base64ToBytes(pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""));
  return `-----BEGIN RSA ${"PRIVATE KEY"}-----\n${bytesToBase64(der.subarray(26))}\n-----END RSA ${"PRIVATE KEY"}-----`;
}
