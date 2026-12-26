import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import type { Connection, Repo } from "./github";

export const account = (env: Env, person: string) => env.ACCOUNT.getByName(person);

interface Pending {
  id: string;
  /** Null while the person is still on GitHub's pages. */
  connection: Connection | null;
  expiresAt: number;
}

/** One person: the repositories they proved they can push to, and their projects. */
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

  /** The project a chat belongs to. It never changes. */
  chat(id: string): string | null {
    return this.ctx.storage.kv.get<string>(`chat:${id}`) ?? null;
  }

  addChat(id: string, project: string): void {
    this.ctx.storage.kv.put(`chat:${id}`, project);
  }

  removeProject(id: string, repo: string, chats: string[]): void {
    this.ctx.storage.kv.delete(`repo:${repo.toLowerCase()}`);
    for (const chat of chats) this.ctx.storage.kv.delete(`chat:${chat}`);
    this.ctx.storage.kv.put("projects", this.projects().filter(entry => entry !== id));
  }
}
