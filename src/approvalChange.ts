import { useCallback, useMemo, useSyncExternalStore } from "react";
import { bridgeApi } from "./api";
import { friendlyError } from "./errors";
import type { AgentArtifactChange, OrgChange } from "./types";

/**
 * The sharing and organization changes agents left for the person, one record
 * per request however many places draw it: the card at the message box and the
 * row in the chat must never disagree about whether it is still waiting.
 *
 * A record lives while something draws it. The first reader loads it, and the
 * last one to leave drops it, so a chat opened later reads the current answer.
 */

export type ApprovalVerdict = "approve" | "deny";

export type ApprovalRecord<T> = {
  /** What Bridge stored, once it has been read. */
  change: T | null;
  /** Why the request cannot be shown any more. */
  gone: string | null;
  deciding: ApprovalVerdict | null;
  error: string | null;
};

type Stored = { sessionId: string; status: string; expiresAt: string };
type Entry<T> = { record: ApprovalRecord<T>; readers: Set<() => void>; expiry?: ReturnType<typeof setTimeout> };

const UNREAD: ApprovalRecord<never> = { change: null, gone: null, deciding: null, error: null };
const UNAVAILABLE = "This request is no longer available.";
/** Bridge expires a request only after its time has passed, so the read comes just after it. */
const AFTER_EXPIRY_MS = 1_000;

export class ApprovalRecords<T extends Stored> {
  private readonly entries = new Map<string, Entry<T>>();

  constructor(
    private readonly read: (id: string) => Promise<T>,
    private readonly send: (id: string, verdict: ApprovalVerdict) => Promise<T>,
  ) {}

  get = (id: string): ApprovalRecord<T> => this.entries.get(id)?.record ?? UNREAD;

  subscribe = (id: string, reader: () => void): (() => void) => {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { record: UNREAD, readers: new Set() };
      this.entries.set(id, entry);
      void this.load(id, entry);
    }
    const held = entry;
    held.readers.add(reader);
    return () => {
      held.readers.delete(reader);
      if (held.readers.size) return;
      clearTimeout(held.expiry);
      if (this.entries.get(id) === held) this.entries.delete(id);
    };
  };

  decide = async (id: string, verdict: ApprovalVerdict): Promise<void> => {
    const entry = this.entries.get(id);
    if (!entry || entry.record.deciding) return;
    this.write(id, entry, { deciding: verdict, error: null });
    try {
      this.write(id, entry, { change: await this.send(id, verdict), deciding: null });
    } catch (cause) {
      this.write(id, entry, { error: friendlyError(cause, "Couldn't record that.") });
      // It may have expired or been answered elsewhere: the settled status
      // replaces the buttons.
      await this.load(id, entry);
      this.write(id, entry, { deciding: null });
    }
  };

  private async load(id: string, entry: Entry<T>): Promise<void> {
    try {
      this.write(id, entry, { change: await this.read(id), gone: null });
    } catch (cause) {
      this.write(id, entry, { change: null, gone: friendlyError(cause, UNAVAILABLE) });
    }
  }

  private write(id: string, entry: Entry<T>, next: Partial<ApprovalRecord<T>>) {
    // An answer that arrives after every reader left belongs to no one.
    if (this.entries.get(id) !== entry) return;
    entry.record = { ...entry.record, ...next };
    if (next.change !== undefined) this.watchExpiry(id, entry);
    for (const reader of entry.readers) reader();
  }

  private watchExpiry(id: string, entry: Entry<T>) {
    clearTimeout(entry.expiry);
    const change = entry.record.change;
    if (change?.status !== "pending") return;
    const left = Date.parse(change.expiresAt) - Date.now();
    // Already past its time and still pending: this read is the newest answer.
    if (!(left > 0)) return;
    entry.expiry = setTimeout(() => void this.load(id, entry), left + AFTER_EXPIRY_MS);
  }
}

export const sharingChanges = new ApprovalRecords<AgentArtifactChange>(
  id => bridgeApi.getAgentArtifactChange(id),
  (id, verdict) => bridgeApi.decideAgentArtifactChange(id, verdict),
);

export const orgChanges = new ApprovalRecords<OrgChange>(
  id => bridgeApi.getOrgChange(id),
  (id, verdict) => bridgeApi.decideOrgChange(id, verdict),
);

/** One request's record. A change is only ever decided from the chat that asked for it. */
export function useApprovalRecord<T extends Stored>(records: ApprovalRecords<T>, id: string, sessionId?: string): ApprovalRecord<T> {
  const subscribe = useCallback((reader: () => void) => records.subscribe(id, reader), [records, id]);
  const record = useSyncExternalStore(subscribe, () => records.get(id), () => UNREAD as ApprovalRecord<T>);
  return ownRecord(record, sessionId);
}

function ownRecord<T extends Stored>(record: ApprovalRecord<T>, sessionId?: string): ApprovalRecord<T> {
  return sessionId && record.change && record.change.sessionId !== sessionId
    ? { ...record, change: null, gone: "This request belongs to another chat." }
    : record;
}

/** The status of each request, by id. One that is not read yet, or is another chat's, has none. */
export function useApprovalStatuses<T extends Stored>(records: ApprovalRecords<T>, ids: readonly string[], sessionId?: string): ReadonlyMap<string, string> {
  const key = ids.join(" ");
  const subscribe = useCallback((reader: () => void) => {
    const leave = key ? key.split(" ").map(id => records.subscribe(id, reader)) : [];
    return () => leave.forEach(stop => stop());
  }, [records, key]);
  const snapshot = useCallback(() => key ? key.split(" ").map(id => `${id}=${ownRecord(records.get(id), sessionId).change?.status ?? ""}`).join(" ") : "", [records, key, sessionId]);
  const statuses = useSyncExternalStore(subscribe, snapshot, () => "");
  return useMemo(() => new Map(statuses.split(" ").filter(pair => pair && !pair.endsWith("=")).map(pair => pair.split("=") as [string, string])), [statuses]);
}
