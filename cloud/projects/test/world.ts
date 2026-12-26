import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { exportJWK, exportPKCS8, generateKeyPair, SignJWT } from "jose";
import { vi } from "vitest";
import { resetAuthCache } from "../../src/auth";
import { base64ToBytes, bytesToBase64, textToBase64 } from "../src/crypto";
import type { ChangedFile } from "../src/pull-request";
import type { NetworkRule } from "../src/sites";
import type { ChatView, HomeView, ProjectView } from "../../../shared/cloud-projects/view";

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
}

interface Machine {
  rules: NetworkRule[];
  env: string;
  shell: string;
  files: { path: string; text: string }[];
  recipe: string | null;
  checkouts: string[];
}

/** Any answer, by the fields the tests read from it. */
type Answered = HomeView & ProjectView & ChatView & { url: string; code: string; id: string; error: string; removed: boolean };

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
  readonly sessions: (string | null)[] = [];
  readonly models: string[] = [];
  readonly replies: Record<string, { ok: boolean; message: string }> = {};
  /** Every exec command, to prove that no secret is ever part of one. */
  readonly commands: string[] = [];
  turns: Turn[] = [];
  changes: { files: ChangedFile[] } | { problem: string } = { files: [] };
  steps: { part: string; code: number; tail?: string }[][] = [];
  signedIn = false;
  repos: unknown[] = [REPO];
  /** Answers the next computer calls with this status. */
  failing = 0;
  private readonly state = new Map<string, { turn: Turn | null; handled: Set<string>; steps: unknown }>();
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
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (path.includes("/git/ref/heads/")) return Response.json({ object: { sha: BASE_SHA } });
    if (method === "GET" && path.includes("/git/commits/")) return Response.json({ tree: { sha: "b".repeat(40) } });
    if (method === "PATCH" && path.includes("/git/refs/heads/")) return body?.force === false ? sha() : Response.json({ message: "Reference does not exist" }, { status: 422 });
    if (path.endsWith("/pulls") || /\/pulls\/\d+$/.test(path)) return Response.json({ number: 12, html_url: "https://github.com/octo/shop/pull/12" });
    return sha();
  }

  private computer(method: string, path: string, body: Record<string, unknown> | null): Response {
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
    if (action === "fork") {
      this.make(String(body?.new_sprite_name));
      return Response.json({}, { status: 201 });
    }
    const machine = this.machines.get(name);
    if (!machine) return Response.json({ code: "not_found" }, { status: 404 });
    if (method === "DELETE" && !action) this.machines.delete(name);
    if (action === "policy/network") machine.rules = body?.rules as NetworkRule[];
    if (action !== "exec") return Response.json({});
    const { command, env: given = {} } = body as { command: string; env?: Record<string, string> };
    this.commands.push(command);
    if (Object.keys(given).length > 64 || Object.values(given).some(value => value.length > 7_900)) return new Response(`${JSON.stringify({ type: "error", error: { code: "invalid_env" } })}\n`);
    const { code = 0, out = "" } = this.exec(name, machine, command, given);
    return new Response(`${JSON.stringify({ type: "exec", exit_status: code, stdout: textToBase64(out), stderr: "" })}\n`);
  }

  private make(name: string): void {
    this.machines.set(name, { rules: [], env: "", shell: "", files: [], recipe: null, checkouts: [] });
    this.state.set(name, { turn: null, handled: new Set(), steps: null });
  }

  private exec(name: string, machine: Machine, command: string, given: Record<string, string>): { code?: number; out?: string } {
    const state = this.state.get(name);
    if (!state) return { code: 1 };
    if (command.startsWith("cat ~/.bridge/prepared")) return { out: "0\n--\n" };
    if (command.includes("claude auth login")) return { out: "https://claude.ai/oauth/authorize?code=true\n" };
    if (command.includes("send-keys")) {
      this.signedIn = given.CODE === "good-code-123";
      return { out: this.signedIn ? "yes" : "" };
    }
    if (command === "claude auth status") return { out: this.signedIn ? '"loggedIn": true' : "" };
    if (command.includes("git fetch")) machine.checkouts.push(given.BR ?? "");
    if (command === "bridge _leave") machine.checkouts.push("(leave)");
    if (command.startsWith("bridge _back")) machine.checkouts.push(given.BRANCH ?? "");
    if (command === "bridge _keys") {
      const files = JSON.parse(decode(given)) as Pick<Machine, "env" | "shell" | "files">;
      Object.assign(machine, { env: files.env, shell: files.shell, files: files.files });
    }
    if (command === "bridge _put") {
      for (const [path, { text }] of Object.entries(JSON.parse(decode(given)) as Record<string, { text: string }>)) {
        if (path.endsWith("/prompt")) this.prompts.push(text);
        if (path.endsWith("/recipe.json")) machine.recipe = text;
      }
    }
    if (command.startsWith("bridge _turn")) {
      this.sessions.push(given.SESSION === "-" ? null : (given.SESSION ?? null));
      this.models.push(`${given.MODEL} ${given.EFFORT}`);
      state.turn = this.turns.shift() ?? { exit: 0 };
      state.handled.clear();
    }
    if (given.JOB?.startsWith("bridge _steps")) {
      const planned = this.steps.shift() ?? [];
      state.steps = { finished: true, steps: planned.map((step, at) => ({ at, name: `${step.part} command`, seconds: 1, ...step })) };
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

  private look(state: { turn: Turn | null; handled: Set<string>; steps: unknown }): unknown {
    const outbox = (state.turn?.outbox ?? []).filter(request => !state.handled.has(String(request.id)));
    const said = [{ type: "system", subtype: "init", session_id: `5e551011-${this.sessions.length}` }, ...(state.turn?.lines ?? []), ...(state.turn?.lines?.some(line => line.type === "result") ? [] : [{ type: "result", subtype: "success", result: "Done" }])];
    const lines = state.handled.has("seen") ? [] : said.map(line => JSON.stringify(line));
    state.handled.add("seen");
    const exit = outbox.length === 0 ? (state.turn?.exit ?? 0) : null;
    return { offset: 1, lines, outbox, exit, stderr: "", alive: exit === null, steps: state.steps };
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

  /** Runs the project's alarms until it waits for somebody. */
  async settle(id: string): Promise<ProjectView> {
    const stub = env.PROJECT.getByName(id);
    for (let round = 0; round < 400; round++) {
      await runDurableObjectAlarm(stub);
      const seen = await this.project(id);
      if (["signin", "waiting", "ready", "stopped"].includes(seen.phase)) return seen;
    }
    throw new Error("the project never came to rest");
  }

  async project(id: string): Promise<ProjectView> {
    return (await this.call<ProjectView>("GET", `/v1/projects/${id}`)).body;
  }

  /** Writes in a chat of `octo/shop`. */
  async say(chat: number, text: string, more: Record<string, unknown> = {}): Promise<{ status: number; body: Answered }> {
    return this.call("POST", `/v1/chats/${chatId(chat)}`, { repo: REPO.full_name, message: crypto.randomUUID(), text, ...more });
  }

  async chat(chat: number, after = 0): Promise<ChatView> {
    return (await this.call<ChatView>("GET", `/v1/chats/${chatId(chat)}?after=${after}`)).body;
  }

  /** What a chat shows, in short: texts, commands with how they ended, and how each turn ended. */
  async shown(chat: number): Promise<string[]> {
    return (await this.chat(chat)).lines.flatMap(({ line }) => {
      const event = JSON.parse(line) as { type: string; subtype: string; result: string; message?: { content: { type: string; text?: string; input?: { command: string }; content?: string; is_error?: boolean }[] } };
      if (event.type === "result") return [`= ${event.subtype}: ${event.result}`];
      return (event.message?.content ?? []).map(part => part.text ?? (part.input ? `$ ${part.input.command}` : `> ${part.is_error ? "failed: " : ""}${part.content}`));
    });
  }

  /** A project that waits for the sign-in to Claude. */
  async start(): Promise<string> {
    await this.connect();
    const { body } = await this.call("POST", "/v1/projects", { repo: REPO.id });
    await this.settle(body.id);
    return body.id;
  }

  /** A project that chat 1 had set up, with one key. */
  async ready(): Promise<string> {
    const id = await this.start();
    await this.say(1, "Hello");
    await this.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    this.turns = [{ outbox: [{ id: "1-a", kind: "recipe", recipe: RECIPE }] }];
    await this.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    await this.settle(id);
    return id;
  }
}

export const chatId = (at: number) => `00000000-0000-4000-8000-${String(at).padStart(12, "0")}`;

export const RECIPE = {
  summary: "A small shop.",
  install: ["make deps"],
  services: [{ name: "web", start: "make serve", ready: "curl -f localhost:3000" }],
  tests: ["make test"],
  proof: ["node /opt/bridge/proof/shop.js"],
  keys: [{ name: "SHOP_KEY", why: "takes payments" }],
  keyFiles: [{ path: "config/.env", keys: { PAYMENT_KEY: "SHOP_KEY" }, text: "PORT=3000" }],
  notes: "Open port 3000.",
  skipped: [],
};

export const machineOf = (world: World, id: string) => {
  const machine = world.machines.get(`bridge-${id}`);
  if (!machine) throw new Error("the project has no computer");
  return machine;
};

/** GitHub's own key format, from the one Web Crypto exports: the same key without its prefix. */
export function pkcs1(pem: string): string {
  const der = base64ToBytes(pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""));
  return `-----BEGIN RSA ${"PRIVATE KEY"}-----\n${bytesToBase64(der.subarray(26))}\n-----END RSA ${"PRIVATE KEY"}-----`;
}
