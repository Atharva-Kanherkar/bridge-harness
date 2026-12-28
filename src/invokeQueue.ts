import type { BridgeMethod } from "./protocol/generated/protocol";

/** Which line a call waits in, with the groups of `LaneClass` in daemon_host.rs. */
export type InvokeLine = "general" | "github" | "input" | "stop";

const STOP_METHODS: ReadonlySet<BridgeMethod> = new Set<BridgeMethod>([
  "sessions/interrupt_turn",
  "sessions/stop_session",
  "sessions/stop_shell_command",
  "sessions/stop_background_task",
]);

const INPUT_METHODS: ReadonlySet<BridgeMethod> = new Set<BridgeMethod>([
  "sessions/submit_input",
  "sessions/run_shell_command",
  "sessions/prepare_turn",
  "sessions/send_turn",
  "approvals/resolve_approval",
  "approvals/resolve_question",
]);

/** The steps before a first message. They can take seconds, so they stay off
 *  the lines that carry other chats' messages and go ahead of waiting reads. */
const CHAT_START_METHODS: ReadonlySet<BridgeMethod> = new Set<BridgeMethod>([
  "sessions/create_configured_chat_session",
  "sessions/start_chat_session",
]);

export function invokeLine(method: BridgeMethod): InvokeLine {
  if (STOP_METHODS.has(method)) return "stop";
  if (INPUT_METHODS.has(method)) return "input";
  return method.startsWith("github/") ? "github" : "general";
}

/** Whether someone is waiting on this call, so it goes ahead of waiting reads. */
export function goesFirst(method: BridgeMethod): boolean {
  return STOP_METHODS.has(method) || INPUT_METHODS.has(method) || CHAT_START_METHODS.has(method);
}

/** Keep UI bursts in JavaScript until a native connection can serve them.
 * Jobs start in arrival order and run once; an error never retries a mutation.
 * Jobs marked `first` start before the others, in their own arrival order. */
export function createInvokeQueue(concurrency: number) {
  let active = 0;
  const first: Array<() => void> = [];
  const waiting: Array<() => void> = [];

  return function enqueue<T>(invoke: () => Promise<T>, goesFirst = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = async () => {
        active += 1;
        try {
          resolve(await invoke());
        } catch (error) {
          reject(error);
        } finally {
          active -= 1;
          (first.shift() ?? waiting.shift())?.();
        }
      };
      if (active < concurrency) void start();
      else (goesFirst ? first : waiting).push(() => void start());
    });
  };
}
