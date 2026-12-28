import { DurableObject } from "cloudflare:workers";
import { Computer, plainVersion, serverFor, serverSites } from "./computer";
import { randomHex, seal, unseal } from "./crypto";
import type { Env } from "./env";
import type { App } from "./github";
import { networkRules } from "./sites";
import { ComputerError, Sprites, UNPAID } from "./sprites";

export const operator = (env: Env) => env.OPERATOR.getByName("operator");

/** The saved state of the plain computer that copies are made from. */
export const CLEAN = "clean";

const LOOK_EVERY_MS = 3_000;
const MAX_FAILURES = 8;

interface Plain {
  name: string;
  version: string;
}
interface Making extends Plain {
  created: boolean;
  failures: number;
}

/** Holds the one GitHub App of this deployment, encrypted, and the plain computer every project starts from. */
export class Operator extends DurableObject<Env> {
  private readonly kv = this.ctx.storage.kv;
  private readonly sprites = new Sprites(this.env.SPRITES_TOKEN ?? "");

  async app(): Promise<App | null> {
    const sealed = this.kv.get<string>("app");
    return sealed ? (JSON.parse(await unseal(this.env.KEY_SECRET, "operator", "app", sealed)) as App) : null;
  }

  /** Keeps the first App only: replacing it would cut every connected repository off. */
  async keep(app: App): Promise<boolean> {
    const sealed = await seal(this.env.KEY_SECRET, "operator", "app", JSON.stringify(app));
    if (this.kv.get("app")) return false;
    this.kv.put("app", sealed);
    return true;
  }

  /** The plain computer to copy, or null while the first one is being made. A newer version is made beside the old one. */
  plain(): string | null {
    const ready = this.kv.get<Plain>("plain");
    const version = plainVersion(serverFor(this.env.SERVER_ARCHIVE));
    if (ready?.version !== version && this.kv.get<Making>("making")?.version !== version) {
      this.kv.put("making", { name: `bridge-plain-${version}-${randomHex(3)}`, version, created: false, failures: 0 } satisfies Making);
      void this.ctx.storage.setAlarm(Date.now());
    }
    return ready?.name ?? null;
  }

  /** Forgets the plain computer when the provider no longer has it, so that the next chat gets a new one made. */
  lost(name: string): void {
    if (this.kv.get<Plain>("plain")?.name === name) this.kv.delete("plain");
  }

  /** When the provider last refused to make the plain computer for want of payment. */
  unpaid(): number | null {
    return this.kv.get<number>("unpaid") ?? null;
  }

  override async alarm(): Promise<void> {
    const making = this.kv.get<Making>("making");
    if (!making) return;
    try {
      if (await this.make(making)) return;
      this.kv.put("making", { ...making, created: true, failures: 0 } satisfies Making);
      void this.ctx.storage.setAlarm(Date.now() + LOOK_EVERY_MS);
    } catch (error) {
      const failures = making.failures + 1;
      console.log(JSON.stringify({ event: "plain_failed", failures, error: error instanceof Error ? error.message.slice(0, 80) : "unknown" }));
      const unpaid = error instanceof ComputerError && error.status === UNPAID;
      if (unpaid) this.kv.put("unpaid", Date.now());
      if (!unpaid && failures < MAX_FAILURES) {
        this.kv.put("making", { ...making, failures } satisfies Making);
        return void this.ctx.storage.setAlarm(Date.now() + 3_000 * failures);
      }
      // The next chat that needs it starts over.
      this.kv.delete("making");
      await this.sprites.remove(making.name).catch(() => undefined);
    }
  }

  private async make({ name, version, created }: Making): Promise<boolean> {
    const computer = new Computer(this.sprites, name);
    if (!created) {
      await this.sprites.create(name);
      await this.sprites.setNetwork(name, networkRules(null, serverSites(this.env.SERVER_ARCHIVE)));
      await this.sprites.keepAwake(name);
      await computer.startPreparing(serverFor(this.env.SERVER_ARCHIVE));
      return false;
    }
    const done = await computer.prepared();
    if (!done) return false;
    if (!done.ok) {
      console.log(JSON.stringify({ event: "prepare_failed", tail: done.tail.slice(-600) }));
      throw new Error("prepare_failed");
    }
    await this.sprites.checkpoint(name, CLEAN);
    await this.sprites.stop(name);
    const old = this.kv.get<Plain>("plain");
    this.kv.put("plain", { name, version } satisfies Plain);
    this.kv.delete("making");
    if (old) await this.sprites.remove(old.name).catch(() => undefined);
    return true;
  }
}
