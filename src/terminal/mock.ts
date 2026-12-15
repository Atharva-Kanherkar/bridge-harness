import type { CreateTerminalParams, TerminalRecord, TerminalSearchHit, TerminalSnapshot, TerminalWorkspace } from "./types";

// Browser preview data is kept separate from the native process implementation.
// Closed terminals stay in the store, as they do in the runtime; the
// workspace view leaves them out.
const stores = new Map<string, TerminalWorkspace>();
function storeOf(workspaceId: string): TerminalWorkspace {
  let store = stores.get(workspaceId);
  if (!store) { store = { terminals: [], layout: null }; stores.set(workspaceId, store); }
  return store;
}
export function mockTerminalWorkspace(workspaceId: string): TerminalWorkspace {
  const store = structuredClone(storeOf(workspaceId));
  return { ...store, terminals: store.terminals.filter(t => t.status !== "closed") };
}
export function mockCreateTerminal(params: CreateTerminalParams): TerminalRecord {
  const workspace = storeOf(params.workspaceId);
  const existing = workspace.terminals.find(t => t.terminalId === params.terminalId);
  if (existing && !params.restart) return structuredClone(existing);
  const now = new Date().toISOString();
  const record: TerminalRecord = { workspaceId: params.workspaceId, terminalId: params.terminalId, generation: crypto.randomUUID(), title: existing?.title ?? params.agentId ?? "Shell", agentId: params.agentId ?? existing?.agentId ?? null, cwd: params.cwd ?? existing?.cwd ?? "/workspace", status: "running", rows: 32, cols: 120, createdAt: now, lastActiveAt: now, exitCode: null, historyTruncated: false, command: existing?.command ?? null, chatId: params.chatId ?? existing?.chatId ?? null, agentSessionId: existing?.agentSessionId ?? null, agentTitle: existing?.agentTitle ?? null, agentStartedAt: existing?.agentStartedAt ?? null };
  workspace.terminals = [...workspace.terminals.filter(t => t.terminalId !== record.terminalId), record];
  return structuredClone(record);
}
export function mockSnapshot(workspaceId: string, terminalId: string): TerminalSnapshot {
  const record = storeOf(workspaceId).terminals.find(t => t.terminalId === terminalId);
  if (!record) throw new Error("Terminal not found");
  return { record, sequence: 0, ansi: `\x1b[90mBrowser preview · open Bridge desktop for a live terminal.\x1b[0m\r\n\r\n${record.agentId ? `${record.agentId} › ` : "$ "}` };
}
export function mockSaveLayout(workspaceId: string, layout: unknown) { storeOf(workspaceId).layout = layout; }
function recordOf(workspaceId: string, terminalId: string): TerminalRecord {
  const record = storeOf(workspaceId).terminals.find(t => t.terminalId === terminalId);
  if (!record) throw new Error("Terminal not found");
  return record;
}
export function mockRenameTerminal(workspaceId: string, terminalId: string, title: string): TerminalRecord {
  const record = recordOf(workspaceId, terminalId);
  record.title = title;
  return structuredClone(record);
}
export function mockCloseTerminal(workspaceId: string, terminalId: string) {
  const record = storeOf(workspaceId).terminals.find(t => t.terminalId === terminalId);
  if (record && record.status !== "closed") Object.assign(record, { status: "closed", closedAt: new Date().toISOString() });
}
const activity = (record: TerminalRecord) => Date.parse(record.lastActiveAt ?? record.createdAt) || 0;
export function mockTerminalHistory(workspaceIds?: string[]): TerminalRecord[] {
  return [...stores.entries()]
    .filter(([id]) => !workspaceIds || workspaceIds.includes(id))
    .flatMap(([, store]) => structuredClone(store.terminals))
    .sort((a, b) => activity(b) - activity(a));
}
export function mockReopenTerminal(workspaceId: string, terminalId: string): TerminalRecord {
  const record = recordOf(workspaceId, terminalId);
  if (record.status === "closed") { record.status = "exited"; record.closedAt = null; }
  return structuredClone(record);
}
export function mockDeleteTerminalHistory(workspaceId: string, terminalId: string) {
  const store = storeOf(workspaceId);
  store.terminals = store.terminals.filter(t => t.terminalId !== terminalId);
}
/** The preview has no saved output, so it matches titles and commands. */
export function mockSearchTerminalHistory(query: string, workspaceIds?: string[]): TerminalSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return [];
  return mockTerminalHistory(workspaceIds)
    .filter(record => [record.title, record.agentTitle, record.command].some(text => text?.toLowerCase().includes(needle)))
    .map(record => ({ record, snippet: "" }));
}
/** Test and preview seeding: a record as the runtime would hold it. */
export function mockSeedTerminal(record: TerminalRecord) {
  const store = storeOf(record.workspaceId);
  store.terminals = [...store.terminals.filter(t => t.terminalId !== record.terminalId), structuredClone(record)];
}
export function mockResetTerminals() { stores.clear(); }
