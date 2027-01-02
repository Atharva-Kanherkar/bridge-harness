import { DurableObject } from "cloudflare:workers";
import { HttpError } from "../../src/http";
import { account } from "./account";
import { chat } from "./chat";
import { checkout, newestCommit, Problem } from "./checkout";
import { Computer } from "./computer";
import { randomHex, seal, unseal } from "./crypto";
import type { Env } from "./env";
import { GitHubError, type Repo } from "./github";
import { CLEAN, operator } from "./operator";
import { redact } from "./redact";
import { replyTo, type Reply } from "./reply";
import { isKeyName, parseSetup } from "./setup";
import { networkRules } from "./sites";
import { AWAKE_MS, cannotCopy, ComputerError, MAX_DEPTH, Sprites } from "./sprites";
import { parseSite } from "../../../shared/cloud-projects/site";
import type { BuildView, HomeView, ProjectView, Setup } from "../../../shared/cloud-projects/view";

export const project = (env: Env, id: string) => env.PROJECT.getByName(id);

/** The saved state of a build that copies are made from. */
export const BUILT = "built";

export interface Identity {
  id: string;
  owner: string;
  login: string;
  repo: Repo;
}

/** What a chat needs to give its computer. */
export interface Material {
  identity: Identity;
  keys: Map<string, string>;
  sites: string[];
  setup: Setup | null;
  /** The computer of the newest build that worked. */
  build: string | null;
}

/** One run of the install script, on a computer of its own. */
interface Build {
  number: number;
  /** Null until it has one. */
  computer: string | null;
  awakeAt: number;
  /** Starts from the plain computer instead of on top of the last build. */
  fresh: boolean;
  /** How many copies in a row led to its computer. */
  depth?: number;
  startedAt: number;
  sha: string | null;
  failures: number;
}

export interface BuildResult {
  number: number;
  ok: boolean;
  /** The install script's exit code, or null when Bridge could not run it. */
  code: number | null;
  seconds: number;
  tail: string;
}
interface LastBuild extends BuildResult {
  at: number;
  sha: string | null;
}

const LOOK_EVERY_MS = 3_000;
const MAX_FAILURES = 8;
const BUILD_MS = 100 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const IN_USE_MS = 7 * DAY_MS;
/** How long a project says that it is being set up, without news from the chat that does it. */
const STEP_MS = 3 * 60 * 60_000;
const MAX_KEY_BYTES = 40_000;

export class Project extends DurableObject<Env> {
  private readonly sql = this.ctx.storage.sql;
  private readonly kv = this.ctx.storage.kv;
  private readonly sprites = new Sprites(this.env.SPRITES_TOKEN ?? "");
  private keys: Promise<Map<string, string>> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS keys (name TEXT PRIMARY KEY, sealed TEXT NOT NULL, at INTEGER NOT NULL);
    `);
  }

  private get who(): Identity {
    const identity = this.kv.get<Identity>("identity");
    if (!identity) throw new HttpError(404, "not_found");
    return identity;
  }
  private get sites(): string[] {
    return this.kv.get<string[]>("sites") ?? [];
  }
  private get setup(): Setup | null {
    return this.kv.get<Setup>("setup") ?? null;
  }
  private get build(): Build | null {
    return this.kv.get<Build>("build") ?? null;
  }
  private get active(): string | null {
    return this.kv.get<string>("active") ?? null;
  }
  /** How many copies in a row led to the newest build that worked. Not known for one that an older version made. */
  private get depth(): number {
    const kept = this.kv.get<{ name: string; depth: number }>("depth");
    return kept && kept.name === this.active ? kept.depth : MAX_DEPTH;
  }
  private get last(): LastBuild | null {
    return this.kv.get<LastBuild>("last") ?? null;
  }

  private log(event: string, fields: Record<string, string | number> = {}): void {
    console.log(JSON.stringify({ event, project: this.kv.get<Identity>("identity")?.id ?? "", ...fields }));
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

  // For the Worker and for this project's chats.

  create(identity: Identity): void {
    if (!this.kv.get("identity")) this.kv.put("identity", identity);
  }

  addChat(id: string): void {
    this.sql.exec("INSERT OR IGNORE INTO chats (id) VALUES (?)", id);
  }

  /** Everything a chat's computer gets. Asking for it counts as using the project. */
  async material(): Promise<Material> {
    this.kv.put("usedAt", Date.now());
    if (this.setup && !this.build && (await this.ctx.storage.getAlarm()) === null) void this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    const identity = this.who;
    const { sites } = this;
    return { identity, keys: await this.values(), sites, setup: this.setup, build: this.active };
  }

  /** Forgets a build whose computer cannot be copied any more, and makes it again. */
  lost(name: string): void {
    if (this.active !== name) return;
    this.kv.delete("active");
    this.ctx.waitUntil(this.sprites.remove(name).catch(() => this.log("remove_failed", { name })));
    this.log("build_lost");
    if (this.setup && !this.build) this.startBuild(true);
  }

  brief(): HomeView["projects"][number] | null {
    const identity = this.kv.get<Identity>("identity");
    return identity ? { id: identity.id, repo: identity.repo.name, setUp: this.setup !== null, build: this.buildView()?.state ?? null, ...this.settingUp() } : null;
  }

  /** The step a chat is at that sets this project up, or null when it is over. */
  atStep(step: number | null): void {
    if (step === null) this.kv.delete("step");
    else this.kv.put("step", { step, at: Date.now() });
  }
  private settingUp(): { step?: number } {
    const found = this.kv.get<{ step: number; at: number }>("step");
    return found && Date.now() - found.at < STEP_MS ? { step: found.step } : {};
  }

  /** Keeps a setup and builds it. The number names the build that shows whether it works. */
  takeSetup(setup: Setup): number {
    this.kv.put("setup", setup);
    return this.startBuild(true);
  }

  /** How build `number` went, or a later one that replaced it. Null while it runs. */
  buildResult(number: number): BuildResult | null {
    const { last } = this;
    return !this.build && last && last.number >= number ? last : null;
  }

  // What the person does.

  private reply(caller: string, action: () => unknown): Promise<Reply> {
    return replyTo(caller, this.kv.get<Identity>("identity")?.owner, async () => (await action()) ?? this.view());
  }

  read(caller: string): Promise<Reply> {
    return this.reply(caller, () => this.view());
  }

  /** `from` is the chat the keys were given in, which looks after itself. */
  setKeys(caller: string, given: Record<string, string | null>, from: string | null): Promise<Reply> {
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
        if (value === null) this.sql.exec("DELETE FROM keys WHERE name = ?", name);
        else this.sql.exec("INSERT OR REPLACE INTO keys (name, sealed, at) VALUES (?, ?, ?)", name, await seal(this.env.KEY_SECRET, id, name, value), Date.now());
      }
      this.keys = null;
      if (this.setup) this.startBuild(false);
      this.tellChats(from);
    });
  }

  setSites(caller: string, sites: string[]): Promise<Reply> {
    return this.reply(caller, () => {
      const clean = sites.map(site => parseSite(site));
      if (clean.length > 100 || clean.includes(null)) throw new HttpError(400, "bad_request", "sites");
      this.kv.put("sites", [...new Set(clean)]);
      this.tellChats(null);
    });
  }

  allowSite(site: string, from: string): void {
    this.kv.put("sites", [...new Set([...this.sites, site])]);
    this.tellChats(from);
  }

  setSetup(caller: string, raw: unknown): Promise<Reply> {
    return this.reply(caller, () => {
      const result = parseSetup(raw);
      if ("problem" in result) throw new HttpError(400, "bad_setup", result.problem);
      this.takeSetup(result.setup);
    });
  }

  buildNow(caller: string): Promise<Reply> {
    return this.reply(caller, () => {
      if (!this.setup) throw new HttpError(409, "no_setup");
      this.startBuild(true);
    });
  }

  remove(caller: string): Promise<Reply> {
    return this.reply(caller, async () => {
      const { id, owner, repo } = this.who;
      const { build } = this;
      await this.ctx.storage.deleteAlarm();
      this.kv.delete("build");
      await Promise.all([
        ...this.chats().map(entry => chat(this.env, owner, entry).destroy()),
        ...[this.active, build?.computer ?? null].filter(name => name !== null).map(name => this.sprites.remove(name)),
      ]);
      await account(this.env, owner).removeProject(id, repo.name);
      this.keys = null;
      await this.ctx.storage.deleteAll();
      return { removed: true };
    });
  }

  private chats(): string[] {
    return this.sql.exec<{ id: string }>("SELECT id FROM chats").toArray().map(({ id }) => id);
  }

  private tellChats(except: string | null): void {
    const { owner } = this.who;
    for (const id of this.chats()) if (id !== except) this.ctx.waitUntil(chat(this.env, owner, id).changed().catch(() => this.log("tell_failed")));
  }

  // Builds.

  /** Replaces a build that still runs: only the newest setup and keys matter. */
  private startBuild(fresh: boolean): number {
    const old = this.build;
    if (old?.computer) this.ctx.waitUntil(this.sprites.remove(old.computer).catch(() => undefined));
    const number = (this.kv.get<number>("builds") ?? 0) + 1;
    this.kv.put("builds", number);
    this.kv.put("build", { number, computer: null, awakeAt: 0, fresh: fresh || old?.fresh === true, startedAt: Date.now(), sha: null, failures: 0 } satisfies Build);
    void this.ctx.storage.setAlarm(Date.now());
    return number;
  }

  override async alarm(): Promise<void> {
    if (!this.kv.get("identity")) return;
    const { build } = this;
    if (!build) return this.refresh();
    try {
      await this.advance(build);
    } catch (error) {
      if (this.build?.number !== build.number) return;
      const failures = build.failures + 1;
      const reason = error instanceof ComputerError || error instanceof GitHubError ? error.message : error instanceof Error ? error.name : "unknown";
      this.log("build_step_failed", { failures, error: reason });
      if (error instanceof Problem) return this.endBuild(build, { code: null, seconds: 0, tail: error.message });
      if (failures >= MAX_FAILURES) return this.endBuild(build, { code: null, seconds: 0, tail: "Bridge could not reach the computer. Build again in a few minutes." });
      this.again({ ...(this.build ?? build), failures }, 3_000 * failures);
    }
  }

  private again(build: Build, inMs: number): void {
    if (this.build?.number !== build.number) return;
    this.kv.put("build", build);
    void this.ctx.storage.setAlarm(Date.now() + inMs);
  }

  /** Once a day, while the project is in use: builds again when the default branch moved. */
  private async refresh(): Promise<void> {
    if (!this.setup || Date.now() - (this.kv.get<number>("usedAt") ?? 0) > IN_USE_MS) return;
    void this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    const newest = await newestCommit(this.env, this.who.repo).catch(() => null);
    if (newest && newest !== this.last?.sha && !this.build) this.startBuild(false);
  }

  private async advance(build: Build): Promise<void> {
    const { setup, active } = this;
    if (!setup) return void this.kv.delete("build");
    if (Date.now() - build.startedAt > BUILD_MS) throw new Problem("The build took too long.");
    if (build.sha === null || !build.computer) {
      // A build on top must leave room for the copy that a chat gets.
      const { depth } = this;
      const top = build.fresh || depth + 2 > MAX_DEPTH ? null : active;
      const plain = top ?? (await operator(this.env).plain());
      if (!plain) return this.again(build, LOOK_EVERY_MS);
      // Each try has a name of its own: the provider keeps one taken for a while after it is removed.
      if (build.computer) await this.sprites.remove(build.computer);
      const computer = new Computer(this.sprites, `bridge-${this.who.id}-b${build.number}-${randomHex(3)}`);
      if (this.build?.number !== build.number) return;
      build = { ...build, computer: computer.name, depth: top ? depth + 1 : 1 };
      this.kv.put("build", build);
      try {
        await this.sprites.fork(plain, top ? BUILT : CLEAN, computer.name);
      } catch (error) {
        if (cannotCopy(error)) await (top ? this.lost(top) : operator(this.env).lost(plain));
        throw error;
      }
      await this.sprites.setNetwork(computer.name, networkRules(this.who.repo.name, this.sites));
      await this.sprites.keepAwake(computer.name);
      await computer.install();
      const sha = await checkout(this.env, computer, this.who.repo, "bridge-build");
      await computer.giveKeys(await this.values(), null);
      await computer.giveSetup(setup);
      await computer.startBuild();
      if (this.build?.number !== build.number) return this.sprites.remove(computer.name);
      return this.again({ ...build, awakeAt: Date.now(), sha, failures: 0 }, LOOK_EVERY_MS);
    }
    const computer = new Computer(this.sprites, build.computer);
    const { awakeAt } = build;
    const tired = Date.now() - awakeAt > AWAKE_MS / 3;
    if (tired) await this.sprites.keepAwake(computer.name);
    const result = await computer.built();
    if (!result) return this.again({ ...build, awakeAt: tired ? Date.now() : awakeAt, failures: 0 }, LOOK_EVERY_MS);
    if (result.code === 0) {
      await this.sprites.checkpoint(computer.name, BUILT);
      await this.sprites.stop(computer.name);
    }
    if (this.build?.number !== build.number) return;
    await this.endBuild(build, { ...result, tail: redact(result.tail, await this.values()) });
  }

  /** A build that worked is what new chats start from. One that did not leaves the last good one in place. */
  private async endBuild(build: Build, { code, seconds, tail }: Pick<BuildResult, "code" | "seconds" | "tail">): Promise<void> {
    const ok = code === 0;
    const name = (this.build ?? build).computer;
    const old = ok ? this.active : name;
    this.kv.put("last", { number: build.number, ok, code, seconds, tail: ok ? "" : tail, at: Date.now(), sha: build.sha } satisfies LastBuild);
    if (ok) {
      this.kv.put("active", name);
      this.kv.put("depth", { name, depth: build.depth ?? MAX_DEPTH });
    }
    this.kv.delete("build");
    void this.ctx.storage.setAlarm(Date.now() + DAY_MS);
    this.log("build_ended", { code: code ?? -1, seconds });
    if (old) await this.sprites.remove(old).catch(() => undefined);
  }

  private buildView(): BuildView | null {
    const { build, last } = this;
    if (build) return { state: "building", at: build.startedAt };
    if (!last) return null;
    return last.ok ? { state: "ready", at: last.at } : { state: "failed", at: last.at, tail: last.tail };
  }

  private view(): ProjectView {
    const { id, repo, login } = this.who;
    return {
      id,
      repo: repo.name,
      login,
      setup: this.setup,
      build: this.buildView(),
      sites: this.sites,
      keys: this.sql.exec<{ name: string; at: number }>("SELECT name, at FROM keys ORDER BY name").toArray(),
    };
  }
}
