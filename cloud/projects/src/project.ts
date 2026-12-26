import { DurableObject } from "cloudflare:workers";
import { HttpError } from "../../src/http";
import { account } from "./account";
import * as lines from "./chat-lines";
import { Computer, PROGRAM, type Look, type Request, type Step } from "./computer";
import { randomHex, seal, unseal } from "./crypto";
import type { Env } from "./env";
import { endToken, github, GitHubError, repoToken, type App, type Repo } from "./github";
import { operator } from "./operator";
import { answersPrompt, carryOnPrompt, failedCheckPrompt, followUpPrompt, setupPrompt, taskPrompt, unfinishedPrompt, type Answer } from "./prompts";
import { checkPullRequest, publish, Refused, type Media, type Published } from "./pull-request";
import { isKeyName, parseRecipe, type Recipe } from "./recipe";
import { keyIn, redact } from "./redact";
import { networkRules, parseSite } from "./sites";
import { ComputerError, Sprites } from "./sprites";
import type { ChatView, HomeView, Phase, ProjectView } from "../../../shared/cloud-projects/view";

export const project = (env: Env, id: string) => env.PROJECT.getByName(id);

/** Where a project is. Every step but `signin`, `waiting` and `idle` is driven by the alarm. */
type At = "create" | "prepare" | "checkout" | "signin" | "start" | "turn" | "waiting" | "check-make" | "check-install" | "check-run" | "idle";
type Work = "setup" | "task";

interface Identity {
  id: string;
  owner: string;
  login: string;
  repo: Repo;
}

interface RequestRow extends Record<string, SqlStorageValue> {
  id: number;
  kind: Answer["kind"];
  name: string;
  why: string;
  state: "open" | "given" | "refused";
  answer: string;
  told: number;
}

/** One chat in the app. It keeps its own branch, pull request and conversation with the agent. */
interface ChatRow extends Record<string, SqlStorageValue> {
  id: string;
  working: number;
  /** Empty until its first task starts. */
  branch: string;
  base: string;
  pr: string | null;
  session: string | null;
  model: string | null;
  effort: string | null;
}

export interface Message {
  id: string;
  text: string;
  model: string | null;
  effort: string | null;
}

export interface Reply {
  status: number;
  body: unknown;
}

const LOOK_EVERY_MS = 3_000;
const TURN_SECONDS = 90 * 60;
const MAX_TURNS = 25;
const MAX_CHECKS = 4;
const MAX_NUDGES = 2;
const MAX_FAILURES = 8;
const MAX_LINES = 20_000;
const MAX_ANSWER = 1_500_000;
const MAX_KEY_BYTES = 40_000;
const AWAKE_MS = 60 * 60_000;
const LARGE_REPO_KB = 700_000;
const SAVED = "clean";

/** A stop the person sees, in words that say what to do. */
class Problem extends Error {}

export class Project extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly kv = this.ctx.storage.kv;
  private readonly sprites = new Sprites(this.env.SPRITES_TOKEN ?? "");
  private keys: Promise<Map<string, string>> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, working INTEGER NOT NULL DEFAULT 0, branch TEXT NOT NULL DEFAULT '', base TEXT NOT NULL DEFAULT '',
        pr TEXT, session TEXT, model TEXT, effort TEXT);
      CREATE TABLE IF NOT EXISTS messages (at INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, chat TEXT NOT NULL, text TEXT NOT NULL, taken INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS lines (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, line TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS keys (name TEXT PRIMARY KEY, sealed TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, why TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', answer TEXT NOT NULL DEFAULT '', told INTEGER NOT NULL DEFAULT 0);
    `);
  }

  private get at(): At {
    return this.kv.get<At>("at") ?? "idle";
  }
  private get resting(): boolean {
    return this.at === "idle";
  }
  private get work(): Work {
    return this.kv.get<Work>("work") ?? "setup";
  }
  private get who(): Identity {
    const identity = this.kv.get<Identity>("identity");
    if (!identity) throw new HttpError(404, "not_found");
    return identity;
  }
  private get recipe(): Recipe | null {
    return this.kv.get<Recipe>("recipe") ?? null;
  }
  private get draft(): Recipe | null {
    return this.kv.get<Recipe>("draft") ?? null;
  }
  private count(name: "turns" | "checks" | "nudges" | "failures"): number {
    return this.kv.get<number>(name) ?? 0;
  }

  private go(at: At, inMs = 0): void {
    this.kv.put("at", at);
    if (at === "signin" || at === "waiting" || at === "idle") return void this.ctx.storage.deleteAlarm();
    void this.ctx.storage.setAlarm(Date.now() + inMs);
  }

  private get desk(): Computer {
    return new Computer(this.sprites, `bridge-${this.who.id}`);
  }
  private get checker(): Computer {
    return new Computer(this.sprites, `bridge-${this.who.id}-check`);
  }

  /** Writes to a chat what its agent said or did, in the agent's own format. */
  private write(line: string, chat = this.chat?.id): void {
    if (!chat) return;
    this.sql.exec("INSERT INTO lines (chat, line) VALUES (?, ?)", chat, line);
    this.sql.exec("DELETE FROM lines WHERE seq <= (SELECT MAX(seq) FROM lines) - ?", MAX_LINES);
  }
  private say(text: string, chat?: string): void {
    this.write(lines.said(text), chat);
  }

  private log(event: string, fields: Record<string, string | number> = {}): void {
    console.log(JSON.stringify({ event, project: this.kv.get<Identity>("identity")?.id ?? "", ...fields }));
  }

  private requests(where: string): RequestRow[] {
    return this.sql.exec<RequestRow>(`SELECT * FROM requests WHERE ${where} ORDER BY id`).toArray();
  }
  /** The chat the computer works for. */
  private get chat(): ChatRow | null {
    const id = this.kv.get<string>("chat");
    return id === undefined ? null : this.chatRow(id);
  }
  private chatRow(id: string): ChatRow | null {
    return this.sql.exec<ChatRow>("SELECT * FROM chats WHERE id = ?", id).toArray()[0] ?? null;
  }
  private unread(chat: string | null = null): { id: string; chat: string; text: string }[] {
    return this.sql.exec<{ id: string; chat: string; text: string }>("SELECT id, chat, text FROM messages WHERE taken = 0 AND chat = coalesce(?, chat) ORDER BY at", chat).toArray();
  }

  private values(): Promise<Map<string, string>> {
    this.keys ??= (async () => {
      const { id } = this.who;
      const rows = this.sql.exec<{ name: string; sealed: string }>("SELECT name, sealed FROM keys ORDER BY name").toArray();
      return new Map(await Promise.all(rows.map(async ({ name, sealed }) => [name, await unseal(this.env.KEY_SECRET, id, name, sealed)] as const)));
    })();
    this.keys.catch(() => (this.keys = null));
    return this.keys;
  }

  private rules() {
    return networkRules(this.who.repo.name, this.kv.get<string[]>("sites") ?? []);
  }

  private async app(): Promise<App> {
    const app = await operator(this.env).app();
    if (!app) throw new Problem("GitHub is not connected any more.");
    return app;
  }

  /** The newest commit of the default branch, with a token that can only read this repository. */
  private async latest(): Promise<{ app: App; token: string; sha: string }> {
    const app = await this.app();
    const { repo } = this.who;
    try {
      const token = await repoToken(app, repo, "read");
      const ref = await github<{ object: { sha: string } }>("GET", `/repos/${repo.name}/git/ref/heads/${repo.defaultBranch}`, token);
      return { app, token, sha: ref.object.sha };
    } catch (error) {
      if (error instanceof GitHubError && [401, 403, 404].includes(error.status)) throw new Problem(`Bridge can no longer read ${repo.name}. Connect GitHub again.`);
      throw error;
    }
  }

  private async checkout(computer: Computer, branch: string, sha?: string): Promise<string> {
    const { app, token, sha: newest } = await this.latest();
    const { repo } = this.who;
    const bot = `${app.slug}[bot]`;
    try {
      await computer.checkout(repo.name, token, sha ?? newest, branch, { name: bot, email: `${bot}@users.noreply.github.com` }, repo.defaultBranch, repo.sizeKb > LARGE_REPO_KB);
    } finally {
      await endToken(token);
    }
    return sha ?? newest;
  }

  // What the person does. Each answers with a status, because an error's class does not survive the trip.

  private async reply(caller: string, action: () => unknown): Promise<Reply> {
    try {
      if (this.kv.get<Identity>("identity")?.owner !== caller) throw new HttpError(404, "not_found");
      return { status: 200, body: (await action()) ?? this.view() };
    } catch (error) {
      if (error instanceof HttpError) return { status: error.status, body: { error: error.code, detail: error.detail } };
      this.log("action_failed", { error: error instanceof Error ? error.message.slice(0, 80) : "unknown" });
      return { status: 502, body: { error: "try_again" } };
    }
  }

  create(identity: Identity): void {
    if (this.kv.get("identity")) return;
    this.kv.put("identity", identity);
    this.go("create");
  }

  brief(): HomeView["projects"][number] | null {
    const identity = this.kv.get<Identity>("identity");
    if (!identity) return null;
    const phase = this.phase();
    return { id: identity.id, repo: identity.repo.name, phase, needs: this.requests("state = 'open'").length + (phase === "signin" ? 1 : 0) };
  }

  read(caller: string): Promise<Reply> {
    return this.reply(caller, () => this.view());
  }

  signIn(caller: string, code: string | null): Promise<Reply> {
    return this.reply(caller, async () => {
      if (this.at !== "signin") throw new HttpError(409, "not_now");
      if (code === null || !(await this.desk.finishSignIn(code.trim()))) {
        this.kv.put("link", await this.desk.startSignIn());
        if (code !== null) throw new HttpError(400, "code_refused");
        return;
      }
      this.kv.delete("link");
      if (this.kv.get("prompt")) this.go("start");
      else this.proceed();
    });
  }

  setKeys(caller: string, given: Record<string, string | null>): Promise<Reply> {
    return this.reply(caller, async () => {
      const { id } = this.who;
      const entries = Object.entries(given);
      if (entries.length === 0 || entries.length > 100 || !entries.every(([name]) => isKeyName(name))) throw new HttpError(400, "bad_request", "names");
      const current = new Map(await this.values());
      for (const [name, value] of entries) {
        if (value === null) current.delete(name);
        else if (value.trim() === "" || value.includes("\0")) throw new HttpError(400, "bad_request", "empty_key");
        else current.set(name, value);
      }
      if ([...current].reduce((size, [name, value]) => size + name.length + value.length, 0) > MAX_KEY_BYTES) throw new HttpError(400, "bad_request", "too_large");
      for (const [name, value] of entries) {
        if (value === null) {
          this.sql.exec("DELETE FROM keys WHERE name = ?", name);
          continue;
        }
        this.sql.exec("INSERT OR REPLACE INTO keys (name, sealed, at) VALUES (?, ?, ?)", name, await seal(this.env.KEY_SECRET, id, name, value), Date.now());
        this.sql.exec("UPDATE requests SET state = 'given' WHERE kind = 'key' AND name = ? AND state = 'open'", name);
      }
      this.keys = null;
      await this.answered(async () => this.desk.giveKeys(await this.values(), this.recipe));
    });
  }

  answer(caller: string, id: number, text: string | null): Promise<Reply> {
    return this.reply(caller, async () => {
      const request = this.requests(`state = 'open' AND id = ${Math.trunc(id) || 0}`)[0];
      if (!request) throw new HttpError(409, "already_answered");
      const allow = text !== null;
      if (request.kind === "key" && allow) throw new HttpError(400, "bad_request", "keys_have_their_own_route");
      if (request.kind === "question" && allow && !text.trim()) throw new HttpError(400, "bad_request", "answer");
      this.sql.exec("UPDATE requests SET state = ?, answer = ? WHERE id = ?", allow ? "given" : "refused", request.kind === "question" ? (text ?? "").slice(0, 8_000) : "", request.id);
      if (request.kind === "site" && allow) this.allowSite(request.name);
      await this.answered(async () => {
        if (request.kind === "site" && allow) await this.sprites.setNetwork(this.desk.name, this.rules());
      });
    });
  }

  setSites(caller: string, sites: string[]): Promise<Reply> {
    return this.reply(caller, async () => {
      const clean = sites.map(site => parseSite(site));
      if (clean.length > 100 || clean.includes(null)) throw new HttpError(400, "bad_request", "sites");
      this.kv.put("sites", [...new Set(clean)]);
      if (this.at !== "create") await this.sprites.setNetwork(this.desk.name, this.rules());
    });
  }

  private allowSite(site: string): void {
    this.kv.put("sites", [...new Set([...(this.kv.get<string[]>("sites") ?? []), site])]);
  }

  /** After an answer: hand it to an agent that is still working, or wake one that has nothing left to wait for. */
  private async answered(deliver: () => Promise<unknown>): Promise<void> {
    if (this.at === "turn") {
      await deliver().catch(error => this.log("deliver_failed", { error: String(error).slice(0, 80) }));
    } else if (this.at === "waiting" && this.requests("state = 'open'").length === 0) {
      this.resumeWithAnswers();
    }
  }

  private resumeWithAnswers(): void {
    const news = this.requests("state != 'open' AND told = 0");
    this.sql.exec("UPDATE requests SET told = 1 WHERE state != 'open'");
    this.kv.put("prompt", news.length > 0 ? answersPrompt(news as Answer[]) : carryOnPrompt);
    this.go("start");
  }

  /**
   * A message from a chat. The first one on a new project has the agent set the
   * project up before it does what the message asks. One chat has the computer
   * at a time; the others wait their turn.
   */
  send(caller: string, chat: string, message: Message): Promise<Reply> {
    return this.reply(caller, () => {
      const text = message.text.trim();
      if (!text || text.length > 20_000) throw new HttpError(400, "bad_request", "text");
      if (this.sql.exec("SELECT 1 FROM messages WHERE id = ?", message.id).toArray().length > 0) return this.chatView(chat, null);
      const from = this.chatRow(chat)?.working ? undefined : (this.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM lines").one().seq ?? 0);
      const first = this.unread(chat).length === 0;
      this.sql.exec("INSERT INTO chats (id, working, model, effort) VALUES (?1, 1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET working = 1, model = ?2, effort = ?3", chat, message.model, message.effort);
      this.sql.exec("INSERT INTO messages (id, chat, text) VALUES (?, ?, ?)", message.id, chat, text);
      this.take(chat, message.id, first);
      return { ...this.chatView(chat, null), from } satisfies ChatView;
    });
  }

  private take(chat: string, message: string, first: boolean): void {
    if (!this.recipe) {
      const host = this.kv.get<string>("chat");
      if (host !== undefined && host !== chat && this.at !== "idle") return this.say("This project is being set up in another chat. I start here when that is done.", chat);
      this.kv.put("chat", chat);
      if (host !== chat || first) {
        if (this.at === "idle") return this.setUp();
        return this.say(["create", "prepare", "checkout", "signin"].includes(this.at) ? "I am getting a computer ready." : "This project is being set up first. I start on your message when that is done.");
      }
    } else if (this.kv.get<string>("chat") !== chat || this.at === "idle") {
      if (this.at === "idle") return this.proceed();
      return this.say("Another chat is using this project's computer. I start here when it is done.", chat);
    }
    this.tellAgent(message);
  }

  /** Gives a message to the agent of the chat that has the computer: at once when it waits, with its next turn when it works. */
  private tellAgent(message: string): void {
    this.sql.exec("INSERT INTO requests (kind, name, why, state, answer) SELECT 'message', '', '', 'given', text FROM messages WHERE id = ?", message);
    this.sql.exec("UPDATE messages SET taken = 1 WHERE id = ?", message);
    if (this.at === "waiting") return this.resumeWithAnswers();
    if (this.at !== "idle") return;
    if (!this.kv.get("session")) return this.setUp();
    this.fresh();
    this.resumeWithAnswers();
  }

  private fresh(): void {
    for (const name of ["problem", "turns", "checks", "nudges", "failures"]) this.kv.delete(name);
  }

  /** Starts the setup, or goes on where it stopped. */
  private setUp(): void {
    const from = this.kv.get<At>("haltedAt");
    this.fresh();
    this.kv.delete("haltedAt");
    if (this.kv.get("session")) {
      this.kv.put("prompt", carryOnPrompt);
      return this.go("start");
    }
    if (from === "create" || from === "prepare" || from === "checkout") return this.go(from);
    this.begin("setup", setupPrompt());
    this.say("This project is new here, so I set it up first: install it, run it and use it like a person would. That happens once. Then I start on your message.");
    this.go("start");
  }

  /** Gives the computer to whoever has waited longest. */
  private proceed(): void {
    const next = this.unread()[0];
    if (!next) return this.go("idle");
    this.kv.put("chat", next.chat);
    const recipe = this.recipe;
    if (!recipe) return this.setUp();
    const mine = this.unread(next.chat);
    const text = mine.map(message => message.text).join("\n\n");
    this.sql.exec("UPDATE messages SET taken = 1 WHERE chat = ?", next.chat);
    const chat = this.chatRow(next.chat);
    if (chat?.branch) {
      this.begin("task", followUpPrompt(text));
      if (chat.session) this.kv.put("session", chat.session);
    } else {
      const words = text.toLowerCase().normalize("NFKD").match(/[a-z0-9]+/g)?.slice(0, 6).join("-").slice(0, 40).replace(/-$/, "") || "change";
      this.sql.exec("UPDATE chats SET branch = ? WHERE id = ?", `bridge/${words}-${randomHex(4)}`, next.chat);
      this.begin("task", taskPrompt(recipe, text));
    }
    this.go("checkout");
  }

  stopChat(caller: string, chat: string): Promise<Reply> {
    return this.reply(caller, async () => {
      const row = this.chatRow(chat);
      if (!row) throw new HttpError(404, "not_found");
      if (this.recipe || this.kv.get<string>("chat") !== chat) this.sql.exec("UPDATE messages SET taken = 1 WHERE chat = ?", chat);
      if (!row.working) return this.chatView(chat, null);
      if (this.kv.get<string>("chat") !== chat || this.at === "idle") this.close(chat, lines.stopped());
      else {
        const turn = this.at === "turn";
        this.halt(null);
        if (turn) await this.desk.stopTurn().catch(() => undefined);
        if (this.recipe) this.proceed();
      }
      return this.chatView(chat, null);
    });
  }

  readChat(caller: string, chat: string, after: number | null): Promise<Reply> {
    return this.reply(caller, () => this.chatView(chat, after));
  }

  /** Tries again to get the computer ready. What stopped later goes on with the next message. */
  retry(caller: string): Promise<Reply> {
    return this.reply(caller, () => {
      const from = this.kv.get<At>("haltedAt");
      if (this.at !== "idle" || !(from === "create" || from === "prepare" || from === "checkout")) throw new HttpError(409, "not_now");
      this.fresh();
      this.go(from);
    });
  }

  remove(caller: string): Promise<Reply> {
    return this.reply(caller, async () => {
      const { id, owner, repo } = this.who;
      const chats = this.sql.exec<{ id: string }>("SELECT id FROM chats").toArray().map(chat => chat.id);
      this.go("idle");
      await Promise.all([this.sprites.remove(this.desk.name), this.sprites.remove(this.checker.name)]);
      await account(this.env, owner).removeProject(id, repo.name, chats);
      this.keys = null;
      await this.ctx.storage.deleteAll();
      return { removed: true };
    });
  }

  // What happens on its own.

  override async alarm(): Promise<void> {
    const at = this.at;
    try {
      await this.advance(at);
      this.kv.delete("failures");
    } catch (error) {
      if (this.at !== at || !this.kv.get("identity")) return;
      const failures = this.count("failures") + 1;
      this.kv.put("failures", failures);
      const name = error instanceof ComputerError || error instanceof GitHubError ? error.message : error instanceof Error ? error.name : "unknown";
      this.log("step_failed", { at, failures, error: name });
      if (error instanceof Problem) this.halt(error.message);
      else if (failures >= MAX_FAILURES) this.halt("Bridge could not reach this project's computer. Try again in a few minutes.");
      else this.go(at, 3_000 * failures);
    }
  }

  private async advance(at: At): Promise<void> {
    switch (at) {
      case "create":
        await this.sprites.create(this.desk.name);
        await this.sprites.setNetwork(this.desk.name, this.rules());
        await this.stayAwake();
        await this.desk.startPreparing();
        this.kv.put("program", PROGRAM);
        return this.next(at, "prepare");
      case "prepare": {
        const done = await this.desk.prepared();
        if (!done) return this.next(at, "prepare", LOOK_EVERY_MS);
        if (!done.ok) {
          this.log("prepare_failed", { tail: done.tail.slice(-600) });
          throw new Problem("The computer could not be prepared.");
        }
        await this.sprites.checkpoint(this.desk.name, SAVED);
        return this.next(at, "checkout");
      }
      case "checkout":
        return this.beginWork();
      case "start":
        return this.startTurn();
      case "turn":
        return this.watchTurn();
      case "check-make":
        return this.makeEmptyComputer();
      case "check-install":
      case "check-run":
        return this.watchCheck(at);
      default:
    }
  }

  /** Moves on, unless the person stopped or removed the project while this step was busy. */
  private next(from: At, to: At, inMs = 0): void {
    if (this.at === from) this.go(to, inMs);
  }

  private begin(work: Work, prompt: string): void {
    this.kv.put("work", work);
    this.kv.put("prompt", prompt);
    for (const name of ["session", "problem", "haltedAt", "turns", "checks", "nudges", "failures", "result"]) this.kv.delete(name);
  }

  private async beginWork(): Promise<void> {
    if (!this.recipe) {
      await this.checkout(this.desk, "bridge-setup");
      if (!(await this.desk.signedIn())) return this.askToSignIn("checkout");
      if (this.at === "checkout") this.proceed();
      return;
    }
    const { chat } = this;
    if (!chat) throw new Problem("There is no chat to work for.");
    const open = this.kv.get<string>("open");
    if (open !== chat.id) {
      await this.upToDate();
      if (open !== undefined) await this.desk.leaveBranch();
      this.kv.delete("open");
      if (chat.base) await this.desk.openBranch(chat.branch);
      else this.sql.exec("UPDATE chats SET base = ? WHERE id = ?", await this.checkout(this.desk, chat.branch), chat.id);
      this.kv.put("open", chat.id);
    }
    this.next("checkout", "start");
  }

  private async upToDate(): Promise<void> {
    if (this.kv.get("program") === PROGRAM) return;
    await this.desk.install();
    this.kv.put("program", PROGRAM);
  }

  private async askToSignIn(from: At): Promise<void> {
    this.kv.put("link", await this.desk.startSignIn());
    this.next(from, "signin");
  }

  private async stayAwake(): Promise<void> {
    if (Date.now() - (this.kv.get<number>("awakeAt") ?? 0) < AWAKE_MS / 3) return;
    await this.sprites.keepAwake(this.desk.name, AWAKE_MS);
    this.kv.put("awakeAt", Date.now());
  }

  private async startTurn(): Promise<void> {
    const turns = this.count("turns") + 1;
    if (turns > MAX_TURNS) throw new Problem("The agent went back and forth too many times. Tell it how to go on.");
    this.kv.delete("awakeAt");
    await this.stayAwake();
    await this.sprites.setNetwork(this.desk.name, this.rules());
    await this.upToDate();
    if (this.recipe) await this.desk.giveRecipe(this.recipe);
    await this.desk.giveKeys(await this.values(), this.recipe);
    const { model = null, effort = null } = this.chat ?? {};
    await this.desk.startTurn(this.kv.get<string>("prompt") ?? carryOnPrompt, { session: this.kv.get<string>("session") ?? null, model, effort }, TURN_SECONDS);
    if (this.at !== "start") return this.desk.stopTurn();
    this.kv.put("turns", turns);
    this.kv.put("offset", 0);
    for (const name of ["lastError", "gone"]) this.kv.delete(name);
    this.next("start", "turn", LOOK_EVERY_MS);
  }

  private async watchTurn(): Promise<void> {
    await this.stayAwake();
    await this.upToDate();
    const look = await this.desk.look(this.kv.get<number>("offset") ?? 0);
    if (this.at !== "turn") return;
    await this.note(look);
    for (const request of look.outbox) await this.handle(request);
    if (this.at !== "turn") return;
    if (look.exit !== null) return this.turnEnded(look);
    const gone = look.alive || look.outbox.length > 0 ? 0 : (this.kv.get<number>("gone") ?? 0) + 1;
    this.kv.put("gone", gone);
    if (gone > 3) {
      this.kv.put("prompt", carryOnPrompt);
      return this.go("start");
    }
    this.go("turn", LOOK_EVERY_MS);
  }

  private async note(look: Look): Promise<void> {
    const keys = await this.values();
    for (const raw of look.lines) {
      const line = redact(raw, keys);
      const event = lines.read(line);
      if (event?.type === "system" && event.subtype === "init") {
        this.kv.put("session", event.session_id);
        if (this.work === "task") this.sql.exec("UPDATE chats SET session = ? WHERE id = ?", event.session_id ?? null, this.chat?.id ?? "");
      } else if (event?.type === "result") {
        // One message can take several turns. The chat hears of the end once, from the last of them.
        this.kv.put("result", line);
        if (event.is_error) this.kv.put("lastError", event.result ?? "");
      } else if (event) {
        this.write(line);
      }
    }
    this.kv.put("offset", look.offset);
  }

  private async handle(request: Request): Promise<void> {
    switch (request.kind) {
      case "key":
      case "site":
      case "question":
        await this.ask(request);
        return this.desk.answer(request.id);
      case "recipe":
        return this.desk.answer(request.id, await this.takeRecipe(request.recipe));
      case "pr":
        return this.desk.answer(request.id, await this.openPullRequest(request));
      default:
        return this.desk.answer(request.id, { ok: false, message: "Bridge could not read that." });
    }
  }

  private async ask(request: Extract<Request, { why: string }>): Promise<void> {
    const keys = await this.values();
    const why = redact(String(request.why), keys).slice(0, 2_000);
    let name = "";
    if (request.kind === "key") {
      if (!isKeyName(request.name) || keys.has(request.name)) return;
      name = request.name;
    } else if (request.kind === "site") {
      const site = parseSite(String(request.name));
      if (!site || this.kv.get<string[]>("sites")?.includes(site)) return;
      name = site;
    }
    const open = this.requests("state = 'open'");
    if (open.length >= 60 || open.some(other => other.kind === request.kind && other.name === name && other.why === why)) return;
    const same = name && open.find(other => other.kind === request.kind && other.name === name);
    if (same) this.sql.exec("UPDATE requests SET why = ? WHERE id = ?", why, same.id);
    else this.sql.exec("INSERT INTO requests (kind, name, why) VALUES (?, ?, ?)", request.kind, name, why);
  }

  private async takeRecipe(raw: unknown): Promise<{ ok: boolean; message: string }> {
    if (this.work !== "setup") return { ok: false, message: "The project is already set up. A recipe is only taken during setup." };
    const result = parseRecipe(raw);
    if ("problem" in result) return { ok: false, message: `The recipe was not accepted: ${result.problem}.` };
    const { recipe } = result;
    const leaked = keyIn(JSON.stringify(recipe), await this.values());
    if (leaked) return { ok: false, message: `The recipe was not accepted: it contains the value of ${leaked}. Use the key's name.` };
    const known = new Set(this.requests("kind = 'key'").map(request => request.name));
    const missing = recipe.keys.find(key => !known.has(key.name) && !this.sql.exec("SELECT 1 FROM keys WHERE name = ?", key.name).toArray().length);
    if (missing) return { ok: false, message: `The recipe was not accepted: nobody was asked for ${missing.name}. Ask with bridge need-key first.` };
    this.kv.put("draft", recipe);
    return { ok: true, message: "Accepted. End your turn now: Bridge tries it on an empty computer." };
  }

  private async openPullRequest(request: Extract<Request, { kind: "pr" }>): Promise<{ ok: boolean; message: string }> {
    const { chat } = this;
    if (this.work !== "task" || !chat) return { ok: false, message: "There is no task to open a pull request for." };
    const { repo, login } = this.who;
    try {
      const changes = await this.desk.changes(chat.base);
      if ("problem" in changes) throw new Refused(changes.problem);
      const media: Media[] = [];
      for (const { path, name, of, hidden } of request.media.slice(0, 13)) media.push({ name: String(name), of, hidden, bytes: await this.desk.media(String(path)) });
      const existing = chat.pr ? (JSON.parse(chat.pr) as Published) : undefined;
      const wanted = { repo: repo.name, base: repo.defaultBranch, baseSha: chat.base, branch: chat.branch, title: String(request.title).trim(), body: String(request.body), files: changes.files, media, requestedBy: login, existing };
      checkPullRequest(wanted, await this.values());
      const token = await repoToken(await this.app(), repo, "write");
      let published: Published;
      try {
        published = await publish(token, wanted);
      } finally {
        await endToken(token);
      }
      this.sql.exec("UPDATE chats SET pr = ? WHERE id = ?", JSON.stringify(published), chat.id);
      this.log("pull_request", { files: changes.files.length, media: media.length });
      return { ok: true, message: `${existing ? "Updated" : "Opened"} ${published.url}` };
    } catch (error) {
      if (error instanceof Refused) return { ok: false, message: `Not published: ${error.message}.` };
      if (error instanceof GitHubError) return { ok: false, message: `GitHub did not accept it (${error.status}): ${error.reason}` };
      throw error;
    }
  }

  private async turnEnded(look: Look): Promise<void> {
    const failed = look.exit !== 0 || this.kv.get("lastError") !== undefined;
    if (failed && !(await this.desk.signedIn())) {
      this.kv.put("prompt", this.kv.get("session") ? carryOnPrompt : (this.kv.get<string>("prompt") ?? carryOnPrompt));
      return this.askToSignIn("turn");
    }
    if (this.at !== "turn") return;
    if (failed) {
      const reason = this.kv.get<string>("lastError") || redact(look.stderr, await this.values()).trim().slice(-300);
      throw new Problem(look.exit === 124 ? "The agent ran out of time." : `Claude stopped: ${reason || "no reason given"}`);
    }
    if (this.requests("state = 'open'").length > 0) {
      await this.sprites.rest(this.desk.name);
      this.kv.delete("awakeAt");
      return this.next("turn", "waiting");
    }
    // An agent that handed in its recipe has already used the keys and sites it was given on the way.
    if (this.draft) this.sql.exec("UPDATE requests SET told = 1 WHERE state = 'given' AND kind IN ('key', 'site')");
    if (this.requests("state != 'open' AND told = 0").length > 0) return this.resumeWithAnswers();
    if (this.work === "setup" && this.draft) return this.go("check-make");
    if (this.work === "task") return this.finish();
    const nudges = this.count("nudges") + 1;
    if (nudges > MAX_NUDGES) {
      throw new Problem("The agent ended without finishing the setup. Read its last message and tell it how to go on.");
    }
    this.kv.put("nudges", nudges);
    this.kv.put("prompt", unfinishedPrompt);
    this.go("start");
  }

  private async finish(): Promise<void> {
    if (this.chat) this.close(this.chat.id, this.kv.get<string>("result") ?? lines.done());
    this.proceed();
    if (this.resting) await this.sprites.stop(this.desk.name);
  }

  /** Ends what a chat asked for, with the line that says how it went. */
  private close(chat: string, result: string): void {
    this.write(result, chat);
    this.sql.exec("UPDATE chats SET working = 0 WHERE id = ?", chat);
  }

  /** Stops the work: for a problem, or because the person said so. */
  private halt(problem: string | null): void {
    if (this.at.startsWith("check-")) this.ctx.waitUntil(this.sprites.remove(this.checker.name).catch(() => undefined));
    this.showSteps(this.steps.map(step => (step.code === undefined ? { ...step, code: 130, tail: "Stopped." } : step)));
    this.kv.put("haltedAt", this.at);
    if (this.chat?.working) this.close(this.chat.id, problem === null ? lines.stopped() : lines.failed(problem));
    if (this.recipe) this.sql.exec("UPDATE requests SET state = 'refused', told = 1 WHERE state = 'open'");
    else {
      this.kv.put("problem", problem ?? "Stopped.");
      for (const { id } of this.sql.exec<{ id: string }>("SELECT id FROM chats WHERE working = 1").toArray()) this.close(id, lines.failed("The setup of this project stopped. Write here to go on with it."));
    }
    this.go("idle");
    this.ctx.waitUntil(this.sprites.rest(this.desk.name));
    this.kv.delete("awakeAt");
  }

  private get steps(): Step[] {
    return this.kv.get<Step[]>("steps") ?? [];
  }

  /** Shows the commands on the empty computer in the chat, each once when it starts and once when it ends. */
  private showSteps(now: Step[]): void {
    for (const line of lines.steps(`${this.who.id}-${this.count("checks")}`, this.steps, now)) this.write(line);
    this.kv.put("steps", now);
  }

  private async makeEmptyComputer(): Promise<void> {
    const recipe = this.draft;
    if (!recipe) throw new Problem("There is no recipe to try.");
    this.say("The setup works here. Now I follow my own steps on an empty computer, to be sure they work without me.");
    this.kv.delete("steps");
    await this.sprites.remove(this.checker.name);
    await this.sprites.fork(this.desk.name, SAVED, this.checker.name);
    await this.sprites.setNetwork(this.checker.name, this.rules());
    await this.sprites.keepAwake(this.checker.name, AWAKE_MS);
    await this.checkout(this.checker, "bridge-check");
    await this.checker.giveRecipe(recipe);
    await this.checker.startSteps(["install"]);
    this.next("check-make", "check-install", LOOK_EVERY_MS);
  }

  private async watchCheck(at: "check-install" | "check-run"): Promise<void> {
    const recipe = this.draft;
    if (!recipe) throw new Problem("There is no recipe to try.");
    await this.stayAwake();
    const { steps: progress } = await this.checker.look(0);
    if (this.at !== at) return;
    const keys = await this.values();
    const seen = (progress?.steps ?? []).map(step => ({ ...step, name: redact(step.name, keys), tail: step.tail === undefined ? undefined : redact(step.tail, keys) }));
    this.showSteps([...(at === "check-run" ? this.steps.filter(step => step.part === "install") : []), ...seen]);
    if (!progress?.finished) return this.go(at, LOOK_EVERY_MS);
    const broken = seen.find(step => step.code);
    if (broken) return this.checkFailed(broken);
    if (at === "check-install") {
      await this.checker.giveKeys(keys, recipe);
      await this.checker.startSteps(["services", "tests", "proof"]);
      return this.next(at, "check-run", LOOK_EVERY_MS);
    }
    this.kv.put("recipe", recipe);
    this.kv.delete("draft");
    this.say("The project works on an empty computer too, so its setup is saved. Now to your message.");
    this.log("setup_done", { turns: this.count("turns"), checks: this.count("checks") + 1 });
    this.sql.exec("UPDATE requests SET told = 1 WHERE state != 'open'");
    this.proceed();
    await this.sprites.remove(this.checker.name);
    if (this.resting) await this.sprites.stop(this.desk.name);
  }

  private async checkFailed(step: Step): Promise<void> {
    await this.sprites.remove(this.checker.name);
    const checks = this.count("checks") + 1;
    this.kv.put("checks", checks);
    if (checks >= MAX_CHECKS) throw new Problem("The setup worked for the agent but not on an empty computer, after several tries.");
    this.kv.delete("draft");
    this.kv.delete("nudges");
    this.kv.put("prompt", failedCheckPrompt(step.part, step.name, step.code ?? 1, step.tail ?? ""));
    this.go("start");
  }

  // What the person sees.

  private phase(): Phase {
    const at = this.at;
    if (at === "signin" || at === "waiting") return at;
    if (at === "idle") return this.kv.get("problem") ? "stopped" : "ready";
    if (at.startsWith("check-")) return "checking";
    if (this.recipe) return "working";
    return at === "start" || at === "turn" ? "setup" : "preparing";
  }

  private view(): ProjectView {
    const { id, repo, login } = this.who;
    const { recipe } = this;
    return {
      id,
      repo: repo.name,
      login,
      phase: this.phase(),
      problem: this.kv.get<string>("problem") ?? null,
      claudeLink: this.at === "signin" ? (this.kv.get<string>("link") ?? null) : null,
      setUp: recipe && { summary: recipe.summary, skipped: recipe.skipped },
      sites: this.kv.get<string[]>("sites") ?? [],
      keys: this.sql.exec<{ name: string; at: number }>("SELECT name, at FROM keys ORDER BY name").toArray(),
      requests: this.requests("state = 'open'").map(({ id: request, kind, name, why }) => ({ id: request, kind, name, why })),
    };
  }

  /** A chat: whether its agent is still busy, and what it wrote after line `after`. */
  private chatView(id: string, after: number | null): ChatView {
    const chat = this.chatRow(id);
    if (!chat) throw new HttpError(404, "not_found");
    const found: ChatView["lines"] = [];
    let size = 0;
    if (after !== null) {
      for (const row of this.sql.exec<ChatView["lines"][number]>("SELECT seq, line FROM lines WHERE chat = ? AND seq > ? ORDER BY seq", id, after)) {
        size += row.line.length;
        if (found.length > 0 && size > MAX_ANSWER) break;
        found.push(row);
      }
    }
    const pr = chat.pr ? (JSON.parse(chat.pr) as Published) : null;
    const project = this.view();
    const active = this.kv.get<string>("chat") === id;
    return { project: active ? project : { ...project, requests: [], claudeLink: null }, active, working: chat.working === 1, pr: pr && { number: pr.number, url: pr.url }, lines: found };
  }
}
