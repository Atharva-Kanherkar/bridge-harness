import { HttpError } from "../../src/http";

/** What an object answers to the Worker: a status, because an error's class does not survive the trip. */
export interface Reply {
  status: number;
  body: unknown;
}

/** Runs what a person asked an object to do, if it is theirs. */
export async function replyTo(caller: string, owner: string | undefined, action: () => unknown): Promise<Reply> {
  try {
    if (owner !== caller) throw new HttpError(404, "not_found");
    return { status: 200, body: await action() };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { error: error.code, detail: error.detail } };
    console.log(JSON.stringify({ event: "action_failed", error: error instanceof Error ? error.message.slice(0, 80) : "unknown" }));
    return { status: 502, body: { error: "try_again" } };
  }
}
