import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalRecords } from "./approvalChange";

type Change = { sessionId: string; status: string; expiresAt: string };
const NOW = new Date("2027-01-01T09:00:00Z");
const change = (status = "pending", minutes = 30): Change =>
  ({ sessionId: "s", status, expiresAt: new Date(NOW.getTime() + minutes * 60_000).toISOString() });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("ApprovalRecords", () => {
  it("reads once for two readers and tells both what was decided", async () => {
    const read = vi.fn(async () => change());
    const records = new ApprovalRecords<Change>(read, async () => change("approved"));
    const box = vi.fn();
    const row = vi.fn();
    records.subscribe("a", box);
    records.subscribe("a", row);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    box.mockClear();
    row.mockClear();
    await records.decide("a", "approve");
    expect(records.get("a").change?.status).toBe("approved");
    expect(box).toHaveBeenCalled();
    expect(row).toHaveBeenCalledTimes(box.mock.calls.length);
  });

  it("sends one decision however often it is pressed", async () => {
    const send = vi.fn(async () => change("approved"));
    const records = new ApprovalRecords<Change>(async () => change(), send);
    records.subscribe("a", () => undefined);
    await settle();
    await Promise.all([records.decide("a", "approve"), records.decide("a", "deny")]);
    expect(send.mock.calls).toEqual([["a", "approve"]]);
  });

  it("reads again when the request expires, and only then", async () => {
    const read = vi.fn(async () => change()).mockResolvedValueOnce(change()).mockResolvedValue(change("expired"));
    const records = new ApprovalRecords<Change>(read, async () => change());
    records.subscribe("a", () => undefined);
    await settle();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(records.get("a").change?.status).toBe("expired");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not read in a loop when a request is past its time and still pending", async () => {
    const read = vi.fn(async () => change("pending", -1));
    const records = new ApprovalRecords<Change>(read, async () => change());
    records.subscribe("a", () => undefined);
    await settle();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("drops the record with its last reader, timer included", async () => {
    const read = vi.fn(async () => change());
    const records = new ApprovalRecords<Change>(read, async () => change());
    const leaveBox = records.subscribe("a", () => undefined);
    const leaveRow = records.subscribe("a", () => undefined);
    await settle();
    leaveBox();
    expect(records.get("a").change?.status).toBe("pending");
    leaveRow();
    expect(records.get("a").change).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    records.subscribe("a", () => undefined);
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows why a decision failed beside the answer Bridge has now", async () => {
    const read = vi.fn(async () => change()).mockResolvedValueOnce(change()).mockResolvedValue(change("moved"));
    const records = new ApprovalRecords<Change>(read, async () => { throw new Error("Already decided."); });
    records.subscribe("a", () => undefined);
    await settle();
    await records.decide("a", "approve");
    expect(records.get("a")).toMatchObject({ change: { status: "moved" }, deciding: null });
    expect(records.get("a").error).toBeTruthy();
  });
});
