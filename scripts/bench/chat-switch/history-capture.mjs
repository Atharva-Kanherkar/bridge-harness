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
     * has settled, says whether the click reused a page: one landed for this
     * chat before the click, and the open read no newest page of its own. A
     * page the app refused or dropped shows up as that second read.
     */
    click(sessionId) {
      const before = reads.length;
      const newest = read => read.sessionId === sessionId && read.newest;
      const landed = reads.some(read => newest(read) && read.landed);
      return () => landed && !reads.slice(before).some(newest);
    },
    totals: () => ({ reads: reads.length, mostAtOnce, bytes }),
  };
}
