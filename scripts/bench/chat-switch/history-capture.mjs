// History reads as the wire sees them: how many went out, how many at once,
// the bytes their answers carried, and whether a click reused one.

export const HISTORY_METHOD = "sessions/get_session_history";

const parse = payload => {
  try { return JSON.parse(payload); } catch { return undefined; }
};

export function createHistoryCapture() {
  const reads = [];
  const out = new Map();
  let mostAtOnce = 0;
  let bytes = 0;
  return {
    sent(payload) {
      if (!payload.includes(HISTORY_METHOD)) return;
      const frame = parse(payload);
      if (frame?.method !== HISTORY_METHOD) return;
      const read = { sessionId: frame.params?.sessionId, newest: !frame.params?.cursor, landed: false };
      reads.push(read);
      out.set(frame.id, read);
      mostAtOnce = Math.max(mostAtOnce, out.size);
    },
    received(payload) {
      if (!out.size) return;
      const frame = parse(payload);
      const read = out.get(frame?.id);
      if (!read) return;
      out.delete(frame.id);
      bytes += Buffer.byteLength(payload, "utf8");
      read.landed = frame.error === undefined && Boolean(frame.result);
    },
    /**
     * Marks the click on a chat. The function it returns, called once the open
     * has settled, says whether the click `reused` a page: one asked for before
     * the click was answered, and the open read no newest page of its own. A
     * page the app refused or dropped shows up as that second read. `ready` is
     * a reused page that had already landed at the click; the rest were taken
     * over while still out.
     */
    click(sessionId) {
      const newest = read => read.sessionId === sessionId && read.newest;
      const asked = reads.filter(newest);
      const landed = asked.some(read => read.landed);
      return () => {
        const reused = asked.some(read => read.landed) && reads.filter(newest).length === asked.length;
        return { reused, ready: reused && landed };
      };
    },
    totals: () => ({ reads: reads.length, mostAtOnce, bytes }),
  };
}
