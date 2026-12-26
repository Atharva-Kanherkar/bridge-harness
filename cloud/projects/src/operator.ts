import { DurableObject } from "cloudflare:workers";
import { seal, unseal } from "./crypto";
import type { Env } from "./env";
import type { App } from "./github";

export const operator = (env: Env) => env.OPERATOR.getByName("operator");

/** Holds the one GitHub App of this deployment, encrypted. */
export class Operator extends DurableObject<Env> {
  async app(): Promise<App | null> {
    const sealed = this.ctx.storage.kv.get<string>("app");
    return sealed ? (JSON.parse(await unseal(this.env.KEY_SECRET, "operator", "app", sealed)) as App) : null;
  }

  /** Keeps the first App only: replacing it would cut every connected repository off. */
  async keep(app: App): Promise<boolean> {
    const sealed = await seal(this.env.KEY_SECRET, "operator", "app", JSON.stringify(app));
    if (this.ctx.storage.kv.get("app")) return false;
    this.ctx.storage.kv.put("app", sealed);
    return true;
  }
}
