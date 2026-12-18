import type { AgentEvent } from "./types";

export const REPLAY_PAGE_SIZE = 500;
export const LAG_REPLAY_SESSIONS = 8;
const MAX_TRACKED_SESSIONS = 256;

export interface LiveReplayDeps {
  replay: (sessionId: string, afterSequence: number, limit: number) => Promise<AgentEvent[]>;
  deliver: (events: AgentEvent[]) => void;
}

export interface LiveReplay {
  observe(event: AgentEvent): void;
  seed(sessionId: string, sequence: number): void;
  lagged(): void;
  idle(): Promise<void>;
}

export function createLiveReplay({ replay, deliver }: LiveReplayDeps): LiveReplay {
  const cursors = new Map<string, number>();
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();

  const touch = (sessionId: string, sequence: number) => {
    const current = cursors.get(sessionId);
    cursors.delete(sessionId);
    cursors.set(sessionId, current === undefined ? sequence : Math.max(current, sequence));
    while (cursors.size > MAX_TRACKED_SESSIONS) cursors.delete(cursors.keys().next().value!);
  };

  const fill = async (sessionId: string) => {
    for (;;) {
      const after = cursors.get(sessionId);
      if (after === undefined) return;
      const page = await replay(sessionId, after, REPLAY_PAGE_SIZE);
      const fresh = page.filter(event => event.sessionId === sessionId && event.sequence > after);
      if (fresh.length) {
        deliver(fresh);
        touch(sessionId, Math.max(...fresh.map(event => event.sequence)));
      }
      if (page.length < REPLAY_PAGE_SIZE || !fresh.length) return;
    }
  };

  const request = (sessionId: string) => {
    if (running.has(sessionId)) { again.add(sessionId); return; }
    const run = (async () => {
      try {
        do {
          again.delete(sessionId);
          await fill(sessionId);
        } while (again.has(sessionId));
      } catch {
        again.delete(sessionId);
      } finally {
        running.delete(sessionId);
      }
    })();
    running.set(sessionId, run);
  };

  return {
    observe(event) {
      if (!(event.sequence > 0)) return;
      const cursor = cursors.get(event.sessionId);
      if (cursor === undefined) { touch(event.sessionId, event.sequence); return; }
      if (event.sequence <= cursor) return;
      if (event.sequence === cursor + 1 && !running.has(event.sessionId)) touch(event.sessionId, event.sequence);
      else request(event.sessionId);
    },
    seed(sessionId, sequence) {
      if (sequence > 0) touch(sessionId, sequence);
    },
    lagged() {
      for (const sessionId of [...cursors.keys()].slice(-LAG_REPLAY_SESSIONS)) request(sessionId);
    },
    async idle() {
      while (running.size) await Promise.all(running.values());
    },
  };
}
