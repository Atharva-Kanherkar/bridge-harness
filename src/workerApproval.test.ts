import { describe, expect, it } from "vitest";
import { asWireKind } from "./transcript/wire";
import type { AgentEvent } from "./types";
import { pendingWorkerApprovalEventId } from "./workerApproval";

const event = (id: number, sessionId: string, kind: string, overrides: Partial<AgentEvent> = {}): AgentEvent => ({
  id, sessionId, sequence: id, protocolVersion: 1, kind: asWireKind(kind), itemId: `i-${id}`, role: null, status: "pending",
  title: null, text: null, data: {}, providerMeta: {}, createdAt: "2026-11-21T10:00:00Z", ...overrides,
});

describe("pendingWorkerApprovalEventId", () => {
  it("finds the worker's own pending approval, not another session's", () => {
    const events = [
      event(4, "parent", "approval.requested", { data: { approvalType: "delegation_path_scope" } }),
      event(9, "child", "permission.requested", { data: { command: "bun install" } }),
    ];
    expect(pendingWorkerApprovalEventId(events, "child")).toBe(9);
    expect(pendingWorkerApprovalEventId(events, "nobody")).toBeUndefined();
  });

  it("returns nothing once the approval has been answered", () => {
    const events = [
      event(9, "child", "permission.requested", { data: { command: "bun install" } }),
      event(10, "child", "permission.resolved", { status: "accept", itemId: "i-9", data: { requestEventId: 9, decision: "accept" } }),
    ];
    expect(pendingWorkerApprovalEventId(events, "child")).toBeUndefined();
  });

  it("leaves a prompt change and a provider's named options to the worker's own card", () => {
    expect(pendingWorkerApprovalEventId([event(3, "child", "approval.requested", { data: { approvalType: "prompt_mutation" } })], "child")).toBeUndefined();
    expect(pendingWorkerApprovalEventId([event(5, "child", "permission.requested", { data: { actions: [{ decision: "accept", optionId: "allow_always", label: "Always" }] } })], "child")).toBeUndefined();
  });
});
