import { useEffect, useReducer, useState } from "react";
import type { Session } from "./types";
import { useLatest } from "./useLatest";

type StopSession = Pick<Session, "id" | "status" | "activeTurnId">;
const delivered = (session: StopSession) => !!session.activeTurnId || ["working", "waiting", "checkpointing"].includes(session.status);

/** Requests belong to session IDs, including requests made before launch has
 * acknowledged a turn. Switching the selected chat never retargets a stop.
 *
 * `read` answers with the host's current copy of a session. An interrupt can
 * overtake a message still on its way, which then starts a turn after the stop.
 * Only a read made once both have answered can tell. */
export function createSessionStops(interrupt: (id: string) => Promise<void>, changed: () => void, failed: (id: string, error: unknown) => void, read: (id: string) => Promise<StopSession | null>) {
  type Send = { cancelled: boolean; finished: boolean; returned: boolean; phase: "preparing" | "starting" | "submitted"; withdrawn?: () => void };
  // `stale`: the chat was already `stopped` when Stop was pressed — its last
  // turn's state, not news about this request — and has not been seen live since.
  // `overtook`: the interrupt left while a captured message was still on its way.
  type Request = { sent: boolean; acknowledged: boolean; overtook: boolean; stale: boolean; captured: Set<Send>; settled: Promise<void>; release: () => void };
  const requests = new Map<string, Request>();
  const sends = new Map<string, Set<Send>>();
  let disposed = false;
  function remove(id: string) { requests.get(id)?.release(); requests.delete(id); }
  function send(id: string) {
    const request = requests.get(id);
    if (!request || request.sent) return;
    request.sent = true;
    request.acknowledged = false;
    request.overtook = [...request.captured].some(item => item.phase !== "preparing" && !item.returned);
    void interrupt(id).then(() => {
      if (disposed || requests.get(id) !== request) return;
      request.acknowledged = true;
      confirm(id, request);
      changed();
    }, error => giveUp(id, request, error));
  }
  function giveUp(id: string, request: Request, error: unknown) {
    if (disposed || requests.get(id) !== request) return;
    remove(id);
    failed(id, error);
    changed();
  }
  function confirm(id: string, request: Request) {
    if (!request.overtook || !request.acknowledged || [...request.captured].some(item => !item.finished)) return;
    void read(id).then(session => {
      if (disposed || requests.get(id) !== request) return;
      request.overtook = false;
      if (session && delivered(session)) {
        request.sent = false;
        send(id);
      }
      changed();
    }, error => giveUp(id, request, error));
  }
  return {
    has: (id?: string) => !!id && requests.has(id),
    /** `withdrawn` runs synchronously when Stop lands before submission: the
     * words never reached the backend, so the sender can hand them back. */
    beginSend(id: string, withdrawn?: () => void) {
      const entry: Send = { cancelled: false, finished: false, returned: false, phase: "preparing", withdrawn };
      const active = sends.get(id) ?? new Set<Send>();
      active.add(entry); sends.set(id, active);
      return {
        ready: requests.get(id)?.settled,
        get cancelled() { return disposed || entry.cancelled; },
        get withdrawn() { return entry.cancelled && entry.phase !== "submitted"; },
        starting() { entry.phase = "starting"; },
        submitted() { entry.phase = "submitted"; },
        stopIfCancelled() {
          entry.returned = true;
          if (entry.cancelled && requests.get(id)?.captured.has(entry)) send(id);
        },
        finish() {
          if (entry.finished) return;
          entry.finished = entry.returned = true; active.delete(entry);
          if (!active.size) sends.delete(id);
          if (disposed) return;
          const request = requests.get(id);
          if (request?.captured.has(entry)) confirm(id, request);
          changed();
        },
      };
    },
    request(session: StopSession) {
      if (disposed || requests.has(session.id)) return;
      const captured = new Set(sends.get(session.id));
      for (const pending of captured) {
        pending.cancelled = true;
        if (pending.phase !== "submitted") pending.withdrawn?.();
      }
      // Preparation is local work we can invalidate immediately. No provider
      // turn needs to be launched merely to make it possible to stop it.
      if (!delivered(session) && captured.size && [...captured].every(item => item.phase === "preparing")) {
        changed(); return;
      }
      let release!: () => void;
      const settled = new Promise<void>(resolve => { release = resolve; });
      requests.set(session.id, { sent: false, acknowledged: false, overtook: false, stale: session.status === "stopped", captured, settled, release });
      changed();
      if (delivered(session)) send(session.id);
    },
    reconcile(sessions: StopSession[], pending: ReadonlySet<string>) {
      let removed = false;
      for (const [id, request] of requests) {
        const session = sessions.find(session => session.id === id);
        if (session && session.status !== "stopped") request.stale = false;
        if (session && delivered(session)) { send(id); continue; }
        if (request.overtook) continue;
        // A captured send still starting owns this request: when its launch
        // returns, it stops what it launched and only then may Stop settle.
        if ([...request.captured].some(item => !item.finished)) continue;
        const stopped = session?.status === "stopped" && !request.stale;
        const pendingSend = !request.captured.size && pending.has(id);
        if ((stopped || !pendingSend) && (!request.sent || request.acknowledged || !session || stopped)) {
          remove(id);
          removed = true;
        }
      }
      if (removed) changed();
    },
    activate() { disposed = false; },
    dispose() { disposed = true; for (const id of requests.keys()) remove(id); for (const active of sends.values()) for (const entry of active) entry.cancelled = true; sends.clear(); },
  };
}

export function useSessionStops(sessions: Session[], pendingIds: ReadonlySet<string>, interrupt: (id: string) => Promise<void>, failed: (id: string, error: unknown) => void, read: (id: string) => Promise<StopSession | null>) {
  const [revision, changed] = useReducer(value => value + 1, 0);
  const callbacks = useLatest({ interrupt, read, failed });
  const [controller] = useState(() => createSessionStops(id => callbacks.current.interrupt(id), changed, (id, error) => callbacks.current.failed(id, error), id => callbacks.current.read(id)));
  useEffect(() => controller.reconcile(sessions, pendingIds), [controller, sessions, pendingIds, revision]);
  // Requests are scoped to this mounted app. Promise callbacks never touch a
  // newer controller after teardown.
  useEffect(() => { controller.activate(); return () => controller.dispose(); }, [controller]);
  return controller;
}
