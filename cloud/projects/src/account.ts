import { DurableObject } from "cloudflare:workers";
import { parseSignIn, together, type SignIn, type Signed } from "./agents";
import { seal, unseal } from "./crypto";
import type { Env } from "./env";
import { byName, findRepo, ownRepos, type Connection, type Repo } from "./github";
import { operator } from "./operator";
import { CLOUD_AGENTS, PLAN, type AgentId } from "../../../shared/cloud-projects/agents";
import type { HomeView } from "../../../shared/cloud-projects/view";

export const account = (env: Env, person: string) => env.ACCOUNT.getByName(person);

interface Pending {
  id: string;
  /** Null while the person is still on GitHub's pages. */
  connection: Connection | null;
  expiresAt: number;
}

const FRESH_MS = 60_000;

/** How a sign-in is kept. `at` tells it from the one before it. */
interface Kept {
  way: string;
  sealed: string;
  at: number;
}

/** One person: the repositories they proved they can push to, their projects and the sign-ins of their agents. */
export class Account extends DurableObject<Env> {
  begin(id: string, ttlMs: number): void {
    this.ctx.storage.kv.put("pending", { id, connection: null, expiresAt: Date.now() + ttlMs } satisfies Pending);
  }

  /** Holds a finished GitHub sign-in until the person confirms it is theirs. */
  offer(id: string, connection: Connection): boolean {
    const pending = this.pending(id);
    if (!pending) return false;
    this.ctx.storage.kv.put("pending", { ...pending, connection } satisfies Pending);
    return true;
  }

  confirm(id: string): boolean {
    const pending = this.pending(id);
    if (!pending?.connection) return false;
    this.ctx.storage.kv.put("connection", pending.connection);
    this.ctx.storage.kv.delete("pending");
    return true;
  }

  private pending(id: string): Pending | null {
    const pending = this.ctx.storage.kv.get<Pending>("pending");
    return pending && pending.id === id && pending.expiresAt > Date.now() ? pending : null;
  }

  connection(): Connection | null {
    return this.ctx.storage.kv.get<Connection>("connection") ?? null;
  }

  disconnect(): void {
    this.ctx.storage.kv.delete("connection");
  }

  private add(login: string, found: Repo[]): void {
    const now = this.connection();
    const fresh = now?.login === login ? found.filter(repo => !now.repos.some(entry => entry.id === repo.id)) : [];
    if (now && fresh.length > 0) this.ctx.storage.kv.put("connection", { ...now, repos: byName([...now.repos, ...fresh]) } satisfies Connection);
  }

  /** Looks for repositories made since the person connected GitHub, at most once a minute. The next read has them. */
  freshen(): void {
    const connection = this.connection();
    if (!connection || Date.now() - (this.ctx.storage.kv.get<number>("looked") ?? 0) < FRESH_MS) return;
    this.ctx.storage.kv.put("looked", Date.now());
    this.ctx.waitUntil((async () => {
      const app = await operator(this.env).app();
      if (app) this.add(connection.login, await ownRepos(app, connection));
    })().catch(error => console.log(JSON.stringify({ event: "freshen_failed", error: String(error).slice(0, 80) }))));
  }

  /** The repository called `name`, asked from GitHub when it is newer than the connection. */
  async repoNamed(name: string): Promise<{ repo: Repo; login: string } | null> {
    const connection = this.connection();
    if (!connection) return null;
    const known = connection.repos.find(entry => entry.name.toLowerCase() === name.toLowerCase());
    if (known) return { repo: known, login: connection.login };
    const app = await operator(this.env).app();
    const repo = app && (await findRepo(app, connection.login, name));
    if (!repo) return null;
    this.add(connection.login, [repo]);
    return { repo, login: connection.login };
  }

  repo(id: number): { repo: Repo; login: string } | null {
    const connection = this.connection();
    const repo = connection?.repos.find(entry => entry.id === id);
    return connection && repo ? { repo, login: connection.login } : null;
  }

  projects(): string[] {
    return this.ctx.storage.kv.get<string[]>("projects") ?? [];
  }

  /** The project of a repository: `id` when it had none. */
  addProject(id: string, repo: string): string {
    const name = `repo:${repo.toLowerCase()}`;
    const known = this.ctx.storage.kv.get<string>(name);
    if (known) return known;
    this.ctx.storage.kv.put(name, id);
    this.ctx.storage.kv.put("projects", [id, ...this.projects()]);
    return id;
  }

  removeProject(id: string, repo: string): void {
    this.ctx.storage.kv.delete(`repo:${repo.toLowerCase()}`);
    this.ctx.storage.kv.put("projects", this.projects().filter(entry => entry !== id));
  }

  private kept(agent: AgentId): Kept | undefined {
    return this.ctx.storage.kv.get<Kept>(`agent:${agent}`);
  }

  /** The agents the person signed in, and how. */
  agents(): HomeView["agents"] {
    const all = (Object.keys(CLOUD_AGENTS) as AgentId[]).map(agent => [agent, this.kept(agent)] as const);
    return Object.fromEntries(all.flatMap(([agent, kept]) => (kept ? [[agent, { way: kept.way, at: kept.at }]] : [])));
  }

  async signed(): Promise<Signed> {
    const names = Object.keys(this.agents()) as AgentId[];
    const open = async (agent: AgentId) => {
      const kept = this.kept(agent);
      if (!kept) return null;
      const values = JSON.parse(await unseal(this.env.KEY_SECRET, this.ctx.id.toString(), agent, kept.sealed)) as SignIn["values"];
      return [agent, { way: kept.way, values, at: kept.at }] as const;
    };
    return together(Object.fromEntries((await Promise.all(names.map(open))).filter(entry => entry !== null)));
  }

  /** Null when it was kept, or the field that is not right. */
  async keepAgent(agent: AgentId, way: string, values: Record<string, unknown>): Promise<string | null> {
    const parsed = parseSignIn(agent, way, values);
    if ("problem" in parsed) return parsed.problem;
    const sealed = await seal(this.env.KEY_SECRET, this.ctx.id.toString(), agent, JSON.stringify(parsed.signIn.values));
    this.ctx.storage.kv.put(`agent:${agent}`, { way, sealed, at: Date.now() } satisfies Kept);
    return null;
  }

  /** Codex renewed the sign-in kept at `at`, which no longer works: every other computer needs the new one. */
  async renewCodex(auth: string, at: number): Promise<void> {
    const kept = this.kept("codex");
    if (kept?.at === at && kept.way === PLAN) await this.keepAgent("codex", PLAN, { auth });
  }

  /** Forgets a sign-in, or only the one kept at `at`: a chat may find an old one refused after a new one came. */
  forgetAgent(agent: AgentId, at?: number): void {
    if (at === undefined || this.kept(agent)?.at === at) this.ctx.storage.kv.delete(`agent:${agent}`);
  }
}
