import { DurableObject } from "cloudflare:workers";
import { HttpError } from "../../src/http";
import { account } from "./account";
import * as lines from "./chat-lines";
import type { Signed } from "./agents";
import { checkout, githubApp, Problem } from "./checkout";
import { Computer, PROGRAM, serverFor, serverSites, type Look, type Request } from "./computer";
import { randomHex } from "./crypto";
import type { Env } from "./env";
import { endToken, GitHubError, repoToken } from "./github";
import { CLEAN, operator } from "./operator";
import { begin, moved, type Change } from "./progress";
import { BUILT, project, type Material } from "./project";
import { carryOnPrompt, failedBuildPrompt, firstPrompt, givenPrompt, refusedPrompt, unsavedPrompt } from "./prompts";
import { checkPullRequest, publish, Refused, type Media, type Published } from "./pull-request";
import { keyIn, redact } from "./redact";
import { replyTo, type Reply } from "./reply";
import { isKeyName, parseSetup } from "./setup";
import { networkRules, type NetworkRule } from "./sites";
import { AWAKE_MS, cannotCopy, ComputerError, GONE, Sprites, UNPAID } from "./sprites";
import { CLOUD_AGENTS, type AgentId } from "../../../shared/cloud-projects/agents";
import { COMPUTER_PARTS, isOver, SET_UP_MESSAGE, SETUP_ORDER, type SetupProgress } from "../../../shared/cloud-projects/setup-progress";
import { parseSite } from "../../../shared/cloud-projects/site";
import type { ChatView, Phase } from "../../../shared/cloud-projects/view";

export const chat = (env: Env, person: string, id: string) => env.CHAT.getByName(`${person}/${id}`);

/** Where a chat is. The alarm drives every step but `waiting` and `idle`. */
type Step = "make" | "checkout" | "start" | "signin" | "turn" | "building" | "waiting" | "idle";

const PHASES: Record<Step, Phase> = { make: "preparing", checkout: "preparing", start: "working", signin: "signin", turn: "working", building: "building", waiting: "waiting", idle: "ready" };

interface Identity {
  id: string;
  owner: string;
  project: string;
}

interface RequestRow extends Record<string, SqlStorageValue> {
  id: number;
  kind: "key" | "site";
  name: string;
  why: string;
  /** 1 when the agent can finish without it. */
  optional: number;
}

/** Something the agent has not been told yet: what the person wrote or answered, or how a build went. */
type News = "message" | "given" | "refused" | "build";

export interface Message {
  id: string;
  text: string;
  harness: AgentId;
  model: string | null;
  effort: string | null;
  /** The memory and rules the agent takes along, as JSON. */
  pack: string;
}

const LOOK_EVERY_MS = 3_000;
const TURN_SECONDS = 90 * 60;
const MAX_TURNS = 25;
const MAX_BUILDS = 3;
const MAX_FAILURES = 8;
const MAX_LINES = 20_000;
const MAX_ANSWER = 1_500_000;
const PLAIN_WAIT_MS = 30 * 60_000;
const SWITCHED_OFF = "Bridge Cloud is switched off right now: the company that runs its computers is waiting for a payment from Bridge. Nothing is wrong with your chat. Write again later.";
/** What agents say when they are not, or no longer, signed in. */
const SIGNED_OUT = /\b401\b|unauthorized|authentication_error|not (logged|signed) in|run \/login|(log|sign) in again|(invalid|incorrect) (x-)?(bearer|auth|api.key|credential)|(token|api key|session) (has |was |is )?(been |already )?(expired|revoked|invalid|used)/i;

/** One chat: its conversation with the agent, and a computer of its own. */
export class Chat extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly kv = this.ctx.storage.kv;
  private readonly sprites = new Sprites(this.env.SPRITES_TOKEN ?? "");
  private known: Promise<Material> | null = null;
  private signIns: Promise<Signed> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS lines (seq INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, why TEXT NOT NULL, optional INTEGER NOT NULL DEFAULT 0, UNIQUE (kind, name));
      CREATE TABLE IF NOT EXISTS news (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL, turn INTEGER);
    `);
    // A chat from before requests could be optional.
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('requests') WHERE name = 'optional'").toArray().length) this.sql.exec("ALTER TABLE requests ADD COLUMN optional INTEGER NOT NULL DEFAULT 0");
  }

  private get step(): Step {
    return this.kv.get<Step>("step") ?? "idle";
  }
  private get who(): Identity {
    const identity = this.kv.get<Identity>("identity");
    if (!identity) throw new HttpError(404, "not_found");
    return identity;
  }
  private get computer(): Computer {
    const name = this.kv.get<string>("computer");
    if (!name) throw new Error("no_computer");
    return new Computer(this.sprites, name);
  }
  private get harness(): AgentId {
    return this.kv.get<AgentId>("harness") ?? "claude";
  }
  private get working(): boolean {
    return this.kv.get("working") === true;
  }
  private get requests(): RequestRow[] {
    return this.sql.exec<RequestRow>("SELECT id, kind, name, why, optional FROM requests ORDER BY id").toArray();
  }
  /** Whether the agent asked for something that it cannot finish without. */
  private get blocked(): boolean {
    return this.requests.some(request => request.optional === 0);
  }
  private count(name: "turns" | "builds" | "failures"): number {
    return this.kv.get<number>(name) ?? 0;
  }

  private go(step: Step, inMs = 0): void {
    this.kv.put("step", step);
    if (step === "waiting" || step === "idle") return void this.ctx.storage.deleteAlarm();
    void this.ctx.storage.setAlarm(Date.now() + inMs);
  }
  /** Moves on, unless the person stopped the chat while this step was busy. */
  private next(from: Step, to: Step, inMs = 0): void {
    if (this.step === from) this.go(to, inMs);
  }

  private write(line: string): void {
    this.sql.exec("INSERT INTO lines (line) VALUES (?)", line);
    this.sql.exec("DELETE FROM lines WHERE seq <= (SELECT MAX(seq) FROM lines) - ?", MAX_LINES);
  }

  private get progress(): SetupProgress | undefined {
    return this.kv.get<SetupProgress>("progress");
  }
  /** Whether the chat shows its work as the steps of a setup. */
  private get steps(): boolean {
    return this.kv.get("steps") === true;
  }
  /** Keeps how far the work is. The chat shows it from the moment it is known to be a setup. */
  private track(change: Change, { isSetup = false, idle = false } = {}): void {
    const before = this.progress;
    if (!before) return;
    const next = moved(before, change, Date.now());
    if (next !== before) this.kv.put("progress", next);
    if (isSetup ? this.steps && next === before : !this.steps || next === before) return;
    this.kv.put("steps", true);
    this.write(lines.setup(next));
    const step = isOver(next) || idle ? null : SETUP_ORDER.indexOf(next.now) + 1;
    this.ctx.waitUntil(project(this.env, this.who.project).atStep(step).catch(() => this.log("step_not_told")));
  }
  /** Starts to keep how far new work is. A setup that was left unsaved goes on, and shows it once the agent says that this is still the setup. */
  private trackNew(text: string, repo: string): void {
    const unsaved = this.steps && this.progress?.state === "waiting" ? this.progress : null;
    const now = Date.now();
    this.kv.put("progress", unsaved ? moved(unsaved, { state: "working" }, now) : begin(repo, now));
    this.kv.delete("steps");
    if (text === SET_UP_MESSAGE) this.track({}, { isSetup: true });
    else if (unsaved) this.tell("given", unsavedPrompt);
  }

  private log(event: string, fields: Record<string, string | number> = {}): void {
    const identity = this.kv.get<Identity>("identity");
    console.log(JSON.stringify({ event, project: identity?.project ?? "", chat: identity?.id ?? "", ...fields }));
  }

  private tell(kind: News, text: string): void {
    this.sql.exec("INSERT INTO news (kind, text) VALUES (?, ?)", kind, text);
  }
  private untold(kind: News | null = null): string[] {
    return this.sql.exec<{ text: string }>("SELECT text FROM news WHERE turn IS NULL AND kind = coalesce(?, kind) ORDER BY id", kind).toArray().map(({ text }) => text);
  }

  private material(): Promise<Material> {
    this.known ??= project(this.env, this.who.project).material();
    this.known.catch(() => (this.known = null));
    return this.known;
  }
  private signed(): Promise<Signed> {
    this.signIns ??= account(this.env, this.who.owner).signed();
    this.signIns.catch(() => (this.signIns = null));
    return this.signIns;
  }
  private forget(): void {
    this.known = null;
    this.signIns = null;
  }
  /** Everything secret on the computer: the project's keys and the sign-ins of the person's agents. */
  private async values(): Promise<Map<string, string>> {
    const [{ keys }, { secrets }] = await Promise.all([this.material(), this.signed()]);
    return new Map([...keys, ...secrets]);
  }
  /** What the computer may reach: what the project needs, and what the agents talk to. */
  private async rules(): Promise<NetworkRule[]> {
    const [{ identity, sites }, agents] = await Promise.all([this.material(), this.signed()]);
    return networkRules(identity.repo.name, [...sites, ...agents.sites, ...serverSites(this.env.SERVER_ARCHIVE)]);
  }

  // For the Worker and the project.

  started(): boolean {
    return this.kv.get("identity") !== undefined;
  }

  begin(identity: Identity): void {
    if (!this.started()) this.kv.put("identity", identity);
  }

  /** The project's keys or websites changed: hands them to the computer, and goes on if that was all the agent waited for. */
  async changed(): Promise<void> {
    if (!this.started()) return;
    this.forget();
    const { keys, sites } = await this.material();
    for (const { id, kind, name } of this.requests) {
      if (kind === "key" ? !keys.has(name) : !sites.includes(name)) continue;
      this.sql.exec("DELETE FROM requests WHERE id = ?", id);
      this.tell("given", givenPrompt(kind, name));
      this.answered(name, "given");
    }
    if (this.step === "turn") {
      await Promise.all([this.sprites.setNetwork(this.computer.name, await this.rules()), this.computer.giveKeys(keys, null)]).catch(error => this.log("deliver_failed", { error: String(error).slice(0, 80) }));
    } else if (this.step === "waiting" && !this.blocked) this.go("start");
  }

  private answered(name: string, state: "given" | "refused"): void {
    this.track({ needs: (this.progress?.needs ?? []).map(need => (need.name === name ? { ...need, state } : need)) });
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.kv.put("step", "idle");
    const name = this.kv.get<string>("computer");
    if (name) await this.sprites.remove(name);
    this.forget();
    await this.ctx.storage.deleteAll();
  }

  // What the person does.

  private reply(caller: string, action: () => unknown): Promise<Reply> {
    return replyTo(caller, this.kv.get<Identity>("identity")?.owner, async () => (await action()) ?? this.view(null));
  }

  read(caller: string, after: number | null): Promise<Reply> {
    return this.reply(caller, () => this.view(after));
  }

  send(caller: string, message: Message): Promise<Reply> {
    return this.reply(caller, async () => {
      const text = message.text.trim();
      if (!text || text.length > 20_000) throw new HttpError(400, "bad_request", "text");
      const { identity } = await this.material();
      if (this.sql.exec("SELECT 1 FROM messages WHERE id = ?", message.id).toArray().length > 0) return;
      const from = this.working ? undefined : (this.sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM lines").one().seq ?? 0);
      this.sql.exec("INSERT INTO messages (id) VALUES (?)", message.id);
      this.tell("message", text);
      this.kv.put("working", true);
      for (const name of ["harness", "model", "effort", "pack"] as const) this.kv.put(name, message[name]);
      if (!this.kv.get("branch")) {
        const words = text.toLowerCase().normalize("NFKD").match(/[a-z0-9]+/g)?.slice(0, 6).join("-").slice(0, 40).replace(/-$/, "") || "change";
        this.kv.put("branch", `bridge/${words}-${randomHex(4)}`);
      }
      if (from !== undefined) for (const name of ["turns", "builds", "failures", "build", "card"]) this.kv.delete(name);
      if (from !== undefined) this.trackNew(text, identity.repo.name);
      if (["idle", "waiting", "building"].includes(this.step)) this.goOn();
      return { ...this.view(null), from } satisfies ChatView;
    });
  }

  /** The first step that is not done yet. */
  private goOn(): void {
    this.go(!this.kv.get("made") ? "make" : this.kv.get("base") ? "start" : "checkout");
  }

  stop(caller: string): Promise<Reply> {
    return this.reply(caller, async () => {
      if (!this.working) return;
      const turn = this.step === "turn";
      this.halt(null);
      if (turn) await this.computer.stopTurn().catch(() => undefined);
    });
  }

  /** Says yes to a website, or no to anything the agent asked for. A yes to a key is its value. */
  answer(caller: string, id: number, allow: boolean): Promise<Reply> {
    return this.reply(caller, async () => {
      const request = this.requests.find(entry => entry.id === id);
      if (!request) throw new HttpError(409, "already_answered");
      if (allow && request.kind === "key") throw new HttpError(400, "bad_request", "keys_have_their_own_route");
      if (allow) {
        await project(this.env, this.who.project).allowSite(request.name, this.who.id);
      } else {
        this.sql.exec("DELETE FROM requests WHERE id = ?", id);
        this.tell("refused", refusedPrompt(request.kind, request.name));
        this.answered(request.name, "refused");
      }
      await this.changed();
    });
  }

  setKeys(caller: string, given: Record<string, string | null>): Promise<Reply> {
    return this.reply(caller, async () => {
      const { status, body } = await project(this.env, this.who.project).setKeys(caller, given, this.who.id);
      if (status !== 200) {
        const { error, detail } = body as { error: string; detail?: string };
        throw new HttpError(status, error, detail);
      }
      await this.changed();
    });
  }

  // What happens on its own.

  override async alarm(): Promise<void> {
    const { step } = this;
    try {
      await this.advance(step);
      if (this.kv.get("failures")) this.kv.delete("failures");
    } catch (error) {
      if (this.step !== step || !this.started()) return;
      this.forget();
      const failures = this.count("failures") + 1;
      this.kv.put("failures", failures);
      this.log("step_failed", { step, failures, error: error instanceof ComputerError || error instanceof GitHubError ? error.message : error instanceof Error ? error.name : "unknown" });
      if (error instanceof Problem) this.halt(error.message);
      else if (error instanceof ComputerError && error.status === UNPAID) this.halt(SWITCHED_OFF);
      else if (this.kv.get("made") && error instanceof ComputerError && error.status === GONE) this.halt("This chat's computer is gone. Start a new chat.");
      else if (failures >= MAX_FAILURES) this.halt("Bridge could not reach this chat's computer. Write again in a few minutes.");
      else this.go(step, 3_000 * failures);
    }
  }

  private async advance(step: Step): Promise<void> {
    switch (step) {
      case "make":
        return this.make();
      case "checkout": {
        this.onComputer(1);
        await this.upToDate();
        const { identity } = await this.material();
        const base = await checkout(this.env, this.computer, identity.repo, this.kv.get<string>("branch") ?? "bridge/change");
        if (this.step !== step) return;
        this.kv.put("base", base);
        if (this.steps) this.track({ specs: (await this.computer.specs().catch(() => null)) ?? undefined });
        if (this.step !== step) return;
        return this.go("start");
      }
      case "start":
        return this.startTurn();
      case "signin":
        return this.watchSignIn();
      case "turn":
        return this.watchTurn();
      case "building":
        return this.watchBuild();
      default:
    }
  }

  /** Copies the newest build of the project, or the plain computer while there is none. */
  private async make(): Promise<void> {
    this.forget();
    const { build } = await this.material();
    const since = this.kv.get<number>("plainSince");
    if (!build && since !== undefined && ((await operator(this.env).unpaid()) ?? 0) >= since) {
      this.kv.delete("plainSince");
      throw new Problem(SWITCHED_OFF);
    }
    const from = build ?? (await operator(this.env).plain());
    if (!from) {
      if (since === undefined) {
        this.kv.put("plainSince", Date.now());
        this.write(lines.said("Bridge is getting its first computer ready. That takes a few minutes and happens once."));
      } else if (Date.now() - since > PLAIN_WAIT_MS) {
        this.kv.delete("plainSince");
        throw new Problem("Bridge could not get a computer ready. Write again in a few minutes.");
      }
      return this.next("make", "make", LOOK_EVERY_MS);
    }
    // A try that failed half way may have left one.
    const left = this.kv.get<string>("computer");
    if (left) await this.sprites.remove(left);
    const name = `bridge-chat-${randomHex(10)}`;
    this.kv.put("computer", name);
    try {
      await this.sprites.fork(from, build ? BUILT : CLEAN, name);
    } catch (error) {
      if (cannotCopy(error)) await (build ? project(this.env, this.who.project).lost(build) : operator(this.env).lost(from));
      throw error;
    }
    await this.sprites.setNetwork(name, await this.rules());
    if (!this.started()) return this.sprites.remove(name);
    this.kv.put("made", true);
    this.kv.put("built", build !== null);
    this.kv.delete("awakeAt");
    this.next("make", "checkout");
  }

  private onComputer(part: number): void {
    if (this.progress?.now === "computer") this.track({ state: "working", signIn: null, words: COMPUTER_PARTS[part] });
    else this.track({ state: "working", signIn: null });
  }

  private async upToDate(): Promise<void> {
    if (this.kv.get("program") === PROGRAM) return;
    await this.computer.install();
    this.kv.put("program", PROGRAM);
  }

  private async stayAwake(): Promise<void> {
    if (Date.now() - (this.kv.get<number>("awakeAt") ?? 0) < AWAKE_MS / 3) return;
    await this.sprites.keepAwake(this.computer.name);
    this.kv.put("awakeAt", Date.now());
  }

  private async startTurn(): Promise<void> {
    const turn = this.count("turns") + 1;
    if (turn > MAX_TURNS) throw new Problem("The agent went back and forth too many times. Tell it how to go on.");
    this.forget();
    this.kv.delete("awakeAt");
    this.onComputer(2);
    const { harness } = this;
    const { agents, at, ownModel } = await this.signed();
    if (at[harness] === undefined) {
      this.kv.put("signInSince", Date.now());
      this.track({ state: "waiting", signIn: harness });
      this.next("start", "signin", LOOK_EVERY_MS);
      return this.sprites.rest(this.computer.name);
    }
    await this.stayAwake();
    const { keys, setup } = await this.material();
    const built = this.kv.get("built") === true;
    await this.sprites.setNetwork(this.computer.name, await this.rules());
    await this.upToDate();
    await this.computer.giveKeys(keys, { agents, pack: this.kv.get<string>("pack") ?? "null" });
    if (setup && built) await this.computer.giveSetup(setup);
    if (this.step !== "start") return;
    const fresh = !this.kv.get("heard");
    const news = [this.kv.get("interrupted") && !fresh && carryOnPrompt, ...this.untold()].filter(Boolean).join("\n\n");
    const mark = this.sql.exec<{ id: number | null }>("SELECT MAX(id) AS id FROM news").one().id ?? 0;
    const prompt = fresh ? firstPrompt(setup, built, news) : news || carryOnPrompt;
    const model = ownModel.has(harness) ? null : (this.kv.get<string>("model") ?? null);
    const effort = model && (this.kv.get<string>("effort") ?? null);
    await this.computer.startTurn(prompt, { server: serverFor(this.env.SERVER_ARCHIVE), harness, model, effort, fresh }, TURN_SECONDS);
    if (this.step !== "start") return this.computer.stopTurn();
    this.sql.exec("UPDATE news SET turn = ? WHERE turn IS NULL AND id <= ?", turn, mark);
    this.kv.put("turns", turn);
    this.kv.put("signedInAt", at[harness]);
    this.kv.put("codexAt", agents.codexAt);
    this.kv.put("offset", 0);
    for (const name of ["gone", "interrupted"]) this.kv.delete(name);
    if (this.progress?.now === "computer") this.track({ step: "read", words: "How it installs and runs" });
    this.go("turn", LOOK_EVERY_MS);
  }

  /** The person may sign in from another chat. */
  private async watchSignIn(): Promise<void> {
    if ((await account(this.env, this.who.owner).agents())[this.harness]) return this.next("signin", "start");
    const waited = Date.now() - (this.kv.get<number>("signInSince") ?? 0);
    this.next("signin", "signin", Math.min(60_000, Math.max(5_000, waited / 20)));
  }

  private async watchTurn(): Promise<void> {
    await this.stayAwake();
    await this.upToDate();
    const look = await this.computer.look(this.kv.get<number>("offset") ?? 0);
    if (this.step !== "turn") return;
    await this.note(look);
    for (const request of look.outbox) await this.handle(request);
    if (this.step !== "turn") return;
    if (look.exit !== null) return this.turnEnded(look);
    const gone = look.alive || look.outbox.length > 0 ? 0 : (this.kv.get<number>("gone") ?? 0) + 1;
    this.kv.put("gone", gone);
    if (gone > 3) return this.again();
    this.go("turn", LOOK_EVERY_MS);
  }

  /** Runs a turn again that did not get to its end. */
  private again(): void {
    this.sql.exec("UPDATE news SET turn = NULL WHERE turn = ?", this.count("turns"));
    this.kv.put("interrupted", true);
    this.go("start");
  }

  private async note(look: Look): Promise<void> {
    const values = await this.values();
    for (const line of look.lines) {
      const said = lines.isLine(line) ? lines.fromComputer(line) : null;
      if (said) this.write(redact(said, values));
    }
    if (look.heard) this.kv.put("heard", true);
    this.kv.put("offset", look.offset);
    if (look.codex) await account(this.env, this.who.owner).renewCodex(look.codex, this.kv.get<number>("codexAt") ?? 0);
  }

  private async handle(request: Request): Promise<void> {
    switch (request.kind) {
      case "key":
      case "site":
        await this.ask(request);
        return this.computer.answer(request.id);
      case "step":
        if (request.step === "install" || request.step === "test") this.track({ step: request.step, words: redact(String(request.words), await this.values()).slice(0, 60) }, { isSetup: true });
        return this.computer.answer(request.id);
      case "setup":
        return this.computer.answer(request.id, await this.takeSetup(request.setup));
      case "pr":
        return this.computer.answer(request.id, await this.openPullRequest(request));
      default:
        return this.computer.answer(request.id, { ok: false, message: "Bridge could not read that." });
    }
  }

  private async ask(request: Extract<Request, { why: string }>): Promise<void> {
    const { keys, sites } = await this.material();
    const name = request.kind === "key" ? (isKeyName(request.name) ? request.name : null) : parseSite(String(request.name));
    if (!name || (request.kind === "key" ? keys.has(name) : sites.includes(name)) || this.requests.length >= 60) return;
    const why = redact(String(request.why), await this.values()).slice(0, 2_000);
    this.sql.exec("INSERT INTO requests (kind, name, why, optional) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (kind, name) DO UPDATE SET why = ?3, optional = ?4", request.kind, name, why, request.optional === true ? 1 : 0);
    const asked = { kind: request.kind, name, optional: request.optional === true, state: "open" } as const;
    this.track({ needs: [...(this.progress?.needs ?? []).filter(need => need.name !== name), asked] });
  }

  private async takeSetup(raw: unknown): Promise<{ ok: boolean; message: string }> {
    const result = parseSetup(raw);
    if ("problem" in result) return { ok: false, message: `The setup was not saved: ${result.problem}.` };
    const leaked = keyIn(JSON.stringify(result.setup), await this.values());
    if (leaked) return { ok: false, message: `The setup was not saved: it contains the value of ${leaked}. Use the variable instead.` };
    this.kv.put("build", await project(this.env, this.who.project).takeSetup(result.setup));
    this.track({}, { isSetup: true });
    // The agent has used the keys and websites it got on the way.
    this.sql.exec("DELETE FROM news WHERE turn IS NULL AND kind = 'given'");
    return { ok: true, message: "Saved. Bridge now runs install on a clean computer. End your turn: you hear from it only if that fails." };
  }

  private async openPullRequest(request: Extract<Request, { kind: "pr" }>): Promise<{ ok: boolean; message: string }> {
    const { login, repo } = (await this.material()).identity;
    const base = this.kv.get<string>("base") ?? "";
    try {
      const changes = await this.computer.changes(base);
      if ("problem" in changes) throw new Refused(changes.problem);
      const media: Media[] = [];
      for (const { path, name, of, hidden } of request.media.slice(0, 13)) media.push({ name: String(name), of, hidden, bytes: await this.computer.media(String(path)) });
      const existing = this.kv.get<Published>("pr");
      const wanted = { repo: repo.name, base: repo.defaultBranch, baseSha: base, branch: this.kv.get<string>("branch") ?? "", title: String(request.title).trim(), body: String(request.body), files: changes.files, media, requestedBy: login, existing };
      checkPullRequest(wanted, await this.values());
      const token = await repoToken(await githubApp(this.env), repo, "write");
      let published: Published;
      try {
        published = await publish(token, wanted);
      } finally {
        await endToken(token);
      }
      this.kv.put("pr", published);
      this.log("pull_request", { files: changes.files.length, media: media.length });
      return { ok: true, message: `${existing ? "Updated" : "Opened"} ${published.url}` };
    } catch (error) {
      if (error instanceof Refused) return { ok: false, message: `Not published: ${error.message}.` };
      if (error instanceof GitHubError) return { ok: false, message: `GitHub did not accept it (${error.status}): ${error.reason}` };
      throw error;
    }
  }

  private async turnEnded(look: Look): Promise<void> {
    if (look.exit === 0) {
      this.kv.put("introduced", true);
      return this.settle("turn");
    }
    const reason = redact(look.stderr, await this.values()).trim().slice(-300);
    if (look.exit !== 124 && SIGNED_OUT.test(reason)) {
      await account(this.env, this.who.owner).forgetAgent(this.harness, this.kv.get<number>("signedInAt") ?? 0);
      if (this.step !== "turn") return;
      // A conversation that never got going starts over, with everything the agent is told at first.
      if (!this.kv.get("introduced")) this.kv.delete("heard");
      return this.again();
    }
    throw new Problem(look.exit === 124 ? "The agent ran out of time. Write to it to go on." : `${CLOUD_AGENTS[this.harness].name} stopped: ${reason || "no reason given"}`);
  }

  /** Between turns: what the agent has to hear comes first, then the build, then the person's answers. */
  private async settle(from: Step): Promise<void> {
    if (this.step !== from) return;
    if (this.untold("message").length > 0 || this.untold("build").length > 0) return this.go("start");
    if (this.kv.get("build") !== undefined) return this.go("building");
    if (this.blocked) {
      this.kv.delete("awakeAt");
      this.track({ state: "waiting" });
      this.go("waiting");
      return this.sprites.rest(this.computer.name);
    }
    if (this.untold().length > 0) return this.go("start");
    // What is left was optional, and the agent finished without it.
    this.sql.exec("DELETE FROM requests");
    this.track({ state: "waiting", needs: (this.progress?.needs ?? []).map(need => (need.state === "open" ? { ...need, state: "refused" } : need)) }, { idle: true });
    this.close(lines.done());
    this.go("idle");
    await this.sprites.stop(this.computer.name);
  }

  private async watchBuild(): Promise<void> {
    const number = this.kv.get<number>("build");
    if (number === undefined) return this.settle("building");
    const card = `build-${this.who.project}-${number}`;
    if (this.kv.get("card") !== card) {
      this.forget();
      const { setup } = await this.material();
      if (this.step !== "building") return;
      this.kv.put("card", card);
      this.write(lines.buildStarted(card));
      this.track({ state: "working", step: "clean", words: this.count("builds") > 0 ? "Once more, from the start" : "The install, from scratch", script: setup?.install });
    }
    const result = await project(this.env, this.who.project).buildResult(number);
    if (this.step !== "building") return;
    if (!result) return this.go("building", LOOK_EVERY_MS);
    this.kv.delete("build");
    this.write(lines.buildEnded(card, result));
    if (result.ok) this.track({ state: "ready", words: "New chats start on it" });
    else if (result.code !== null && this.count("builds") + 1 < MAX_BUILDS) {
      this.kv.put("builds", this.count("builds") + 1);
      this.tell("build", failedBuildPrompt(result.code, result.tail));
      this.track({ words: "It failed, and the agent fixes it" });
    } else {
      this.track({ state: "failed", words: "The install script fails there" });
      this.write(lines.said("The setup is saved, but its install script did not work on a clean computer. Chats still start, without it. Tell me to try again, or change it in Settings."));
    }
    await this.settle("building");
  }

  /** Ends what a message asked for, with the line that says how it went. */
  private close(result: string): void {
    this.write(result);
    this.kv.put("working", false);
    this.kv.delete("pack");
  }

  /** Stops the work: for a problem, or because the person said so. */
  private halt(problem: string | null): void {
    if (this.step === "building") this.write(lines.buildEnded(this.kv.get<string>("card") ?? "", { number: 0, ok: false, code: null, seconds: 0, tail: "Stopped waiting for it. The build goes on." }));
    this.track({ state: "stopped", signIn: null });
    if (this.working) this.close(problem === null ? lines.stopped() : lines.failed(problem));
    this.sql.exec("DELETE FROM requests");
    // After a problem, what the agent never heard goes along with the person's next message.
    if (problem === null) this.sql.exec("DELETE FROM news WHERE turn IS NULL");
    this.kv.delete("build");
    this.kv.delete("awakeAt");
    this.go("idle");
    if (this.kv.get("made")) this.ctx.waitUntil(this.sprites.rest(this.computer.name));
  }

  /** Whether the agent is still busy, and what it wrote after line `after`. */
  private view(after: number | null): ChatView {
    const found: ChatView["lines"] = [];
    let size = 0;
    if (after !== null) {
      for (const row of this.sql.exec<ChatView["lines"][number]>("SELECT seq, line FROM lines WHERE seq > ? ORDER BY seq", after)) {
        size += row.line.length;
        if (found.length > 0 && size > MAX_ANSWER) break;
        found.push(row);
      }
    }
    const pr = this.kv.get<Published>("pr");
    return {
      phase: PHASES[this.step],
      working: this.working,
      steps: this.steps && this.progress !== undefined && !isOver(this.progress),
      signIn: this.step === "signin" ? this.harness : null,
      requests: this.requests.map(request => ({ ...request, optional: request.optional === 1 })),
      pr: pr ? { number: pr.number, url: pr.url } : null,
      lines: found,
    };
  }
}
