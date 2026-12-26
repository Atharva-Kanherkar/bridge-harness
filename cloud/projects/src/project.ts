import { DurableObject } from "cloudflare:workers";
import { HttpError } from "../../src/http";
import { account } from "./account";
import { Computer, type Look, type Request, type Step } from "./computer";
import { randomHex, seal, unseal } from "./crypto";
import type { Env } from "./env";
import { endToken, github, GitHubError, repoToken, type App, type Repo } from "./github";
import { operator } from "./operator";
import { answersPrompt, carryOnPrompt, failedCheckPrompt, setupPrompt, taskPrompt, unfinishedPrompt, type Answer } from "./prompts";
import { checkPullRequest, publish, Refused, type Media, type Published } from "./pull-request";
import { isKeyName, parseRecipe, type Recipe } from "./recipe";
import { keyIn, redact } from "./redact";
import { networkRules, parseSite } from "./sites";
import { ComputerError, Sprites } from "./sprites";
import type { HomeView, Phase, ProjectView } from "../../../shared/cloud-projects/view";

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

interface RunRow extends Record<string, SqlStorageValue> {
  id: string;
  text: string;
  state: "working" | "done" | "stopped";
  branch: string;
  base: string;
  pr: string | null;
  outcome: string;
  at: number;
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
const MAX_EVENTS = 4_000;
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
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS keys (name TEXT PRIMARY KEY, sealed TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, why TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', answer TEXT NOT NULL DEFAULT '', told INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, text TEXT NOT NULL, state TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL,
        pr TEXT, outcome TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
    `);
  }

  private get at(): At {
    return this.kv.get<At>("at") ?? "idle";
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

  private say(kind: string, text: string): void {
    this.sql.exec("INSERT INTO events (at, kind, text) VALUES (?, ?, ?)", Date.now(), kind, text);
    this.sql.exec("DELETE FROM events WHERE seq <= (SELECT MAX(seq) FROM events) - ?", MAX_EVENTS);
  }

  private log(event: string, fields: Record<string, string | number> = {}): void {
    console.log(JSON.stringify({ event, project: this.kv.get<Identity>("identity")?.id ?? "", ...fields }));
  }

  private requests(where: string): RequestRow[] {
    return this.sql.exec<RequestRow>(`SELECT * FROM requests WHERE ${where} ORDER BY id`).toArray();
  }
  private get run(): RunRow | null {
    return this.sql.exec<RunRow>("SELECT * FROM runs ORDER BY at DESC LIMIT 1").toArray()[0] ?? null;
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
      return { status: 200, body: (await action()) ?? this.view(null) };
    } catch (error) {
      if (error instanceof HttpError) return { status: error.status, body: { error: error.code, detail: error.detail } };
      this.log("action_failed", { error: error instanceof Error ? error.message.slice(0, 80) : "unknown" });
      return { status: 502, body: { error: "try_again" } };
    }
  }

  create(identity: Identity): void {
    if (this.kv.get("identity")) return;
    this.kv.put("identity", identity);
    this.say("step", "Getting a computer ready");
    this.go("create");
  }

  brief(): HomeView["projects"][number] | null {
    const identity = this.kv.get<Identity>("identity");
    if (!identity) return null;
    const phase = this.phase();
    return { id: identity.id, repo: identity.repo.name, phase, needs: this.requests("state = 'open'").length + (phase === "signin" ? 1 : 0) };
  }

  read(caller: string, after: number | null): Promise<Reply> {
    return this.reply(caller, () => this.view(after));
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
      this.say("step", "Signed in to Claude");
      if (!this.kv.get("prompt")) this.kv.put("prompt", setupPrompt());
      this.go("start");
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

  startTask(caller: string, text: string): Promise<Reply> {
    return this.reply(caller, async () => {
      const recipe = this.recipe;
      if (!recipe) throw new HttpError(409, "not_ready");
      if (this.at !== "idle") throw new HttpError(409, "busy");
      if (!text.trim() || text.length > 20_000) throw new HttpError(400, "bad_request", "text");
      const id = randomHex(4);
      const words = text.toLowerCase().normalize("NFKD").match(/[a-z0-9]+/g)?.slice(0, 6).join("-").slice(0, 40).replace(/-$/, "") || "change";
      this.sql.exec("INSERT INTO runs (id, text, state, branch, base, at) VALUES (?, ?, 'working', ?, '', ?)", id, text.trim(), `bridge/${words}-${id}`, Date.now());
      this.begin("task", taskPrompt(recipe, text.trim()));
      this.say("person", text.trim());
      this.go("checkout");
    });
  }

  /** A word to the agent: at once when it is idle, with the next answers when it is working. */
  tell(caller: string, text: string): Promise<Reply> {
    return this.reply(caller, () => {
      if (!text.trim() || text.length > 20_000) throw new HttpError(400, "bad_request", "text");
      if (!this.kv.get("session")) throw new HttpError(409, "not_now");
      if (!["turn", "start", "waiting", "idle"].includes(this.at)) throw new HttpError(409, "busy");
      this.sql.exec("INSERT INTO requests (kind, name, why, state, answer) VALUES ('message', '', '', 'given', ?)", text.trim());
      this.say("person", text.trim());
      if (this.at === "turn" || this.at === "start") return;
      this.kv.delete("problem");
      for (const counter of ["turns", "nudges", "failures"]) this.kv.delete(counter);
      this.markRun("working");
      this.resumeWithAnswers();
    });
  }

  stop(caller: string): Promise<Reply> {
    return this.reply(caller, async () => {
      if (["idle", "signin"].includes(this.at)) return;
      const turn = this.at === "turn";
      this.halt("Stopped.");
      if (turn) await this.desk.stopTurn().catch(() => undefined);
    });
  }

  retry(caller: string): Promise<Reply> {
    return this.reply(caller, () => {
      const from = this.kv.get<At>("haltedAt");
      if (this.at !== "idle" || !this.kv.get("problem") || !from) throw new HttpError(409, "not_now");
      this.kv.delete("problem");
      for (const counter of ["turns", "checks", "nudges", "failures"]) this.kv.delete(counter);
      if (from === "turn" || from === "waiting") {
        this.kv.put("prompt", carryOnPrompt);
        this.markRun("working");
        this.go("start");
      } else {
        this.markRun("working");
        this.go(from.startsWith("check-") ? "check-make" : from);
      }
    });
  }

  remove(caller: string): Promise<Reply> {
    return this.reply(caller, async () => {
      const { id, owner } = this.who;
      this.go("idle");
      await Promise.all([this.sprites.remove(this.desk.name), this.sprites.remove(this.checker.name)]);
      await account(this.env, owner).removeProject(id);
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
    for (const name of ["session", "problem", "haltedAt", "turns", "checks", "nudges", "failures", "lastText"]) this.kv.delete(name);
  }

  private async beginWork(): Promise<void> {
    const run = this.work === "task" ? this.run : null;
    const branch = run?.branch ?? "bridge-setup";
    if (!run) this.say("step", "Copying the repository");
    const sha = await this.checkout(this.desk, branch);
    if (run) {
      this.sql.exec("UPDATE runs SET base = ? WHERE id = ?", sha, run.id);
      return this.next("checkout", "start");
    }
    if (await this.desk.signedIn()) {
      this.kv.put("prompt", setupPrompt());
      return this.next("checkout", "start");
    }
    await this.askToSignIn("checkout");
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
    if (this.recipe) await this.desk.giveRecipe(this.recipe);
    await this.desk.giveKeys(await this.values(), this.recipe);
    await this.desk.startTurn(this.kv.get<string>("prompt") ?? carryOnPrompt, this.kv.get<string>("session") ?? null, TURN_SECONDS);
    if (this.at !== "start") return this.desk.stopTurn();
    this.kv.put("turns", turns);
    this.kv.put("offset", 0);
    for (const name of ["lastError", "gone"]) this.kv.delete(name);
    if (turns === 1) this.say("step", this.work === "setup" ? "The agent is setting up the project" : "The agent is working on it");
    this.next("start", "turn", LOOK_EVERY_MS);
  }

  private async watchTurn(): Promise<void> {
    await this.stayAwake();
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
    for (const event of look.events) {
      if (event.kind === "session") {
        this.kv.put("session", event.text);
        continue;
      }
      const text = redact(event.text, keys);
      if (event.kind === "result") {
        this.kv.put("lastText", text);
        if (event.error) this.kv.put("lastError", text);
        continue;
      }
      this.say(event.kind, text);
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
    const run = this.run;
    if (this.work !== "task" || !run) return { ok: false, message: "There is no task to open a pull request for." };
    const { repo, login } = this.who;
    try {
      const changes = await this.desk.changes(run.base);
      if ("problem" in changes) throw new Refused(changes.problem);
      const media: Media[] = [];
      for (const { path, name, of, hidden } of request.media.slice(0, 13)) media.push({ name: String(name), of, hidden, bytes: await this.desk.media(String(path)) });
      const existing = run.pr ? (JSON.parse(run.pr) as Published) : undefined;
      const wanted = { repo: repo.name, base: repo.defaultBranch, baseSha: run.base, branch: run.branch, title: String(request.title).trim(), body: String(request.body), files: changes.files, media, requestedBy: login, existing };
      checkPullRequest(wanted, await this.values());
      const token = await repoToken(await this.app(), repo, "write");
      let published: Published;
      try {
        published = await publish(token, wanted);
      } finally {
        await endToken(token);
      }
      this.sql.exec("UPDATE runs SET pr = ? WHERE id = ?", JSON.stringify(published), run.id);
      this.say("pr", published.url);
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
    if (this.work === "task" && this.run?.pr) return this.finishRun();
    const nudges = this.count("nudges") + 1;
    if (nudges > (this.work === "setup" ? MAX_NUDGES : 1)) {
      if (this.work === "task") return this.finishRun();
      throw new Problem("The agent ended without finishing the setup. Read its last message and tell it how to go on.");
    }
    this.kv.put("nudges", nudges);
    this.kv.put("prompt", unfinishedPrompt(this.work));
    this.go("start");
  }

  private async finishRun(): Promise<void> {
    this.markRun("done");
    this.go("idle");
    await this.sprites.stop(this.desk.name);
  }

  private markRun(state: RunRow["state"]): void {
    if (this.work === "task" && this.run) this.sql.exec("UPDATE runs SET state = ?, outcome = ? WHERE id = ?", state, this.kv.get<string>("lastText") ?? "", this.run.id);
  }

  private halt(problem: string): void {
    if (this.at.startsWith("check-")) this.ctx.waitUntil(this.sprites.remove(this.checker.name).catch(() => undefined));
    this.kv.put("haltedAt", this.at);
    this.kv.put("problem", problem);
    this.markRun("stopped");
    this.go("idle");
    this.ctx.waitUntil(this.sprites.rest(this.desk.name));
    this.kv.delete("awakeAt");
  }

  private async makeEmptyComputer(): Promise<void> {
    const recipe = this.draft;
    if (!recipe) throw new Problem("There is no recipe to try.");
    this.say("step", "Following the recipe on an empty computer");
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
    const before = at === "check-run" ? (this.kv.get<Step[]>("steps") ?? []).filter(step => step.part === "install") : [];
    this.kv.put("steps", [...before, ...seen]);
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
    this.say("step", "The project works on an empty computer");
    this.log("setup_done", { turns: this.count("turns"), checks: this.count("checks") + 1 });
    this.go("idle");
    await Promise.all([this.sprites.remove(this.checker.name), this.sprites.stop(this.desk.name)]);
  }

  private async checkFailed(step: Step): Promise<void> {
    await this.sprites.remove(this.checker.name);
    const checks = this.count("checks") + 1;
    this.kv.put("checks", checks);
    this.say("step", `The recipe failed on an empty computer: ${step.name}`);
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
    if (this.work === "task") return "working";
    return at === "start" || at === "turn" ? "setup" : "preparing";
  }

  private view(after: number | null): ProjectView {
    const { id, repo, login } = this.who;
    const events =
      after === null ? [] : this.sql.exec<ProjectView["events"][number]>("SELECT * FROM (SELECT seq, at, kind, text FROM events WHERE seq > ? ORDER BY seq DESC LIMIT 400) ORDER BY seq", after).toArray();
    const recipe = this.recipe;
    return {
      project: {
        id,
        repo: repo.name,
        login,
        phase: this.phase(),
        work: this.work,
        problem: this.kv.get<string>("problem") ?? null,
        claudeLink: this.at === "signin" ? (this.kv.get<string>("link") ?? null) : null,
        setUp: recipe && { summary: recipe.summary, skipped: recipe.skipped, services: recipe.services.map(service => service.name), tests: recipe.tests.length, proof: recipe.proof.length },
        steps: (this.kv.get<Step[]>("steps") ?? []).map(({ part, name, running, code, seconds }) => ({ part, name, running: running ?? false, code: code ?? null, seconds: seconds ?? null })),
        sites: this.kv.get<string[]>("sites") ?? [],
        keys: this.sql.exec<{ name: string; at: number }>("SELECT name, at FROM keys ORDER BY name").toArray(),
        requests: this.requests("state = 'open'").map(({ id: request, kind, name, why }) => ({ id: request, kind, name, why })),
        runs: this.sql
          .exec<RunRow>("SELECT * FROM runs ORDER BY at DESC LIMIT 30")
          .toArray()
          .map(({ id: runId, text, state, at, outcome, pr }) => {
            const published = pr ? (JSON.parse(pr) as Published) : null;
            return { id: runId, text, state, at, outcome, pr: published && { number: published.number, url: published.url } };
          }),
      },
      events,
    };
  }
}
