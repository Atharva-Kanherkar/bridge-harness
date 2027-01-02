/** Who a person is in an organization, asked from the Bridge Cloud API. */
import { HttpError } from "../../src/http";
import type { Membership } from "../../../shared/cloud-projects/rights";
import type { Env } from "./env";

/** Someone who was removed keeps their rights for at most this long. */
export const KEEP_MS = 60_000;
const WAIT_MS = 5_000;
const MAX_KEPT = 5_000;

const kept = new Map<string, { at: number; found: Membership }>();

/** Tests only: forget every answer. */
export const forgetMemberships = () => kept.clear();

/**
 * The person's standing and the organization's choices, or null when they are not in it.
 * Answers `503 try_again` when the API cannot say, so nothing new starts on a guess.
 */
export async function membership(env: Env, person: string, org: string): Promise<Membership | null> {
  const key = `${org} ${person}`;
  const at = Date.now();
  const known = kept.get(key);
  if (known && at - known.at < KEEP_MS) return known.found;
  kept.delete(key);
  let found: Membership | null;
  try {
    if (!env.CLOUD) throw new Error("no CLOUD binding");
    found = await Promise.race([
      env.CLOUD.membership(person, org),
      scheduler.wait(WAIT_MS).then(() => {
        throw new Error("no answer in time");
      }),
    ]);
  } catch (error) {
    console.log(JSON.stringify({ event: "membership_failed", error: error instanceof Error ? error.message : "unknown" }));
    throw new HttpError(503, "try_again");
  }
  if (!found) return null;
  if (kept.size >= MAX_KEPT) kept.clear();
  kept.set(key, { at, found });
  return found;
}
