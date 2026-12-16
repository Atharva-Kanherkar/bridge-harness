// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArrangeProjectsParams, CreateProjectGroupParams, CreateProjectGroupResult, ProjectLayout, SetProjectCollapsedParams, UpdateProjectGroupParams } from "./protocol/generated/protocol";

const api = vi.hoisted(() => ({
  getProjectLayout: vi.fn<() => Promise<ProjectLayout>>(),
  arrangeProjects: vi.fn<(params: ArrangeProjectsParams) => Promise<ProjectLayout>>(),
  setProjectCollapsed: vi.fn<(params: SetProjectCollapsedParams) => Promise<ProjectLayout>>(),
  createProjectGroup: vi.fn<(params: CreateProjectGroupParams) => Promise<CreateProjectGroupResult>>(),
  updateProjectGroup: vi.fn<(params: UpdateProjectGroupParams) => Promise<ProjectLayout>>(),
  deleteProjectGroup: vi.fn<(id: string) => Promise<ProjectLayout>>(),
  onProjectLayoutChanged: vi.fn<(handler: () => void) => Promise<() => void>>(),
  hint: undefined as undefined | (() => void),
}));

vi.mock("./api", () => ({ bridgeApi: api }));

import {
  arrangeProjects,
  COALESCE_MS,
  createProjectGroup,
  deleteProjectGroup,
  MAX_RETRY_MS,
  renameProjectGroup,
  resetProjectLayoutStore,
  RETRY_MS,
  setProjectCollapsed,
  useProjectLayout,
  useProjectLayoutReady,
} from "./projectLayout";
import { projectWorld } from "./projectLayoutRules";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = projectWorld([{ id: "web-app" }], [{ id: "notes", projectId: null }]);
// Top level: Work, then notes.
const CORE: ProjectLayout = {
  groups: [{ id: "work", name: "Work", parentId: null, position: 0, collapsed: false, color: null }],
  places: [{ item: { kind: "workspace", id: "notes" }, groupId: null, position: 1, collapsed: false }],
};
const NOTES_FIRST: ProjectLayout = {
  groups: [{ id: "work", name: "Work", parentId: null, position: 1, collapsed: false, color: null }],
  places: [{ item: { kind: "workspace", id: "notes" }, groupId: null, position: 0, collapsed: false }],
};
const toFront: ArrangeProjectsParams = { container: { kind: "root" }, children: [{ kind: "workspace", id: "notes" }] };

let root: Root;
let host: HTMLDivElement;
/** Draws the layout as JSON, so a test reads what a component sees. */
function Probe() {
  const ready = useProjectLayoutReady();
  return createElement("pre", { "data-ready": ready }, JSON.stringify(useProjectLayout()));
}
const movable = () => host.querySelector("pre")!.dataset.ready === "true";
const drawn = (): ProjectLayout => JSON.parse(host.textContent ?? "null") as ProjectLayout;
const position = (layout: ProjectLayout, id: string) =>
  layout.groups.find(group => group.id === id)?.position ?? layout.places.find(place => place.item.id === id)?.position;

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

beforeEach(async () => {
  resetProjectLayoutStore();
  api.getProjectLayout.mockReset().mockResolvedValue(CORE);
  api.arrangeProjects.mockReset();
  api.setProjectCollapsed.mockReset();
  api.createProjectGroup.mockReset();
  api.updateProjectGroup.mockReset();
  api.deleteProjectGroup.mockReset();
  api.onProjectLayoutChanged.mockReset().mockImplementation(async handler => { api.hint = handler; return () => { api.hint = undefined; }; });
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("project layout store", () => {
  it("loads core's layout on first use", () => {
    expect(api.getProjectLayout).toHaveBeenCalledTimes(1);
    expect(drawn()).toEqual(CORE);
  });

  it("retries a failed first read, and moves nothing until a layout lands", async () => {
    act(() => root.unmount());
    resetProjectLayoutStore();
    vi.useFakeTimers();
    api.getProjectLayout.mockReset().mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(CORE);
    root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    expect(movable()).toBe(false);
    // The rail has no groups to show yet, so this order would empty them all.
    let result!: Awaited<ReturnType<typeof arrangeProjects>>;
    await act(async () => { result = await arrangeProjects(toFront, world); });
    expect(result.ok).toBe(false);
    expect(api.arrangeProjects).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_MS); });
    expect(api.getProjectLayout).toHaveBeenCalledTimes(2);
    expect(movable()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_MS); });
    expect(api.getProjectLayout).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_MS); });
    expect(api.getProjectLayout).toHaveBeenCalledTimes(3);
    expect(movable()).toBe(true);
    expect(drawn()).toEqual(CORE);
    await act(async () => { await vi.advanceTimersByTimeAsync(MAX_RETRY_MS * 2); });
    expect(api.getProjectLayout).toHaveBeenCalledTimes(3);
  });

  it("turns moves off when a later reread fails, and a hint brings the retry forward", async () => {
    expect(movable()).toBe(true);
    vi.useFakeTimers();
    api.getProjectLayout.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(NOTES_FIRST);
    act(() => { api.hint?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(COALESCE_MS); });
    expect(movable()).toBe(false);
    expect(drawn()).toEqual(CORE);
    act(() => { api.hint?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(COALESCE_MS); });
    expect(movable()).toBe(true);
    expect(drawn()).toEqual(NOTES_FIRST);
  });

  it("rereads once per burst of hints", async () => {
    vi.useFakeTimers();
    api.getProjectLayout.mockResolvedValue(NOTES_FIRST);
    act(() => { api.hint?.(); api.hint?.(); api.hint?.(); });
    await act(async () => { vi.advanceTimersByTime(COALESCE_MS); });
    vi.useRealTimers();
    await settle();
    expect(api.getProjectLayout).toHaveBeenCalledTimes(2);
    expect(drawn()).toEqual(NOTES_FIRST);
  });

  it("shows a move at once, then keeps core's answer", async () => {
    let answer!: (layout: ProjectLayout) => void;
    api.arrangeProjects.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    let pending!: ReturnType<typeof arrangeProjects>;
    act(() => { pending = arrangeProjects(toFront, world); });
    expect(position(drawn(), "notes")).toBe(0);
    expect(position(drawn(), "work")).toBe(1);
    expect(api.arrangeProjects).toHaveBeenCalledWith(toFront);
    await act(async () => { answer(CORE); await pending; });
    expect(drawn()).toEqual(CORE);
    expect(await pending).toEqual({ ok: true });
  });

  it("sends a move its own rules refuse, without guessing, and keeps core's answer", async () => {
    api.arrangeProjects.mockResolvedValue(NOTES_FIRST);
    // The app does not know "fresh" yet; core does.
    const params: ArrangeProjectsParams = { container: { kind: "root" }, children: [{ kind: "workspace", id: "fresh" }] };
    let result!: Awaited<ReturnType<typeof arrangeProjects>>;
    await act(async () => { result = await arrangeProjects(params, world); });
    expect(result).toEqual({ ok: true });
    expect(drawn()).toEqual(NOTES_FIRST);
  });

  it("reads core's layout again when a move is refused, and says why", async () => {
    api.arrangeProjects.mockRejectedValue(new Error("A group can't go inside itself."));
    let result!: Awaited<ReturnType<typeof arrangeProjects>>;
    await act(async () => { result = await arrangeProjects(toFront, world); });
    await settle();
    expect(result).toEqual({ ok: false, message: "A group can't go inside itself." });
    expect(api.getProjectLayout).toHaveBeenCalledTimes(2);
    expect(drawn()).toEqual(CORE);
  });

  it("undoes a refused move even when the reread fails too", async () => {
    api.arrangeProjects.mockRejectedValue(new Error("Method not found"));
    api.getProjectLayout.mockRejectedValue(new Error("Method not found"));
    await act(async () => { await arrangeProjects(toFront, world); });
    await settle();
    expect(drawn()).toEqual(CORE);
  });

  it("keeps a newer move when an older one is refused", async () => {
    let refuse!: (error: Error) => void;
    api.arrangeProjects
      .mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }))
      .mockResolvedValueOnce(NOTES_FIRST);
    api.getProjectLayout.mockRejectedValue(new Error("offline"));
    let first!: ReturnType<typeof arrangeProjects>;
    act(() => { first = arrangeProjects({ container: { kind: "root" }, children: [{ kind: "group", id: "work" }] }, world); });
    await act(async () => { await arrangeProjects(toFront, world); });
    await act(async () => { refuse(new Error("refused")); await first; });
    await settle();
    expect(drawn()).toEqual(NOTES_FIRST);
  });

  it("folds at once and asks core to keep it", async () => {
    let answer!: (layout: ProjectLayout) => void;
    api.setProjectCollapsed.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    let pending!: ReturnType<typeof setProjectCollapsed>;
    act(() => { pending = setProjectCollapsed({ kind: "group", id: "work" }, true); });
    expect(drawn().groups[0].collapsed).toBe(true);
    expect(api.setProjectCollapsed).toHaveBeenCalledWith({ item: { kind: "group", id: "work" }, collapsed: true });
    const folded = { ...CORE, groups: [{ ...CORE.groups[0], collapsed: true }] };
    await act(async () => { answer(folded); await pending; });
    expect(drawn()).toEqual(folded);
  });

  it("renames at once, and deletes and creates with core's answer", async () => {
    const renamed = { ...CORE, groups: [{ ...CORE.groups[0], name: "Clients" }] };
    api.updateProjectGroup.mockResolvedValue(renamed);
    await act(async () => { await renameProjectGroup("work", "Clients"); });
    expect(api.updateProjectGroup).toHaveBeenCalledWith({ id: "work", name: "Clients" });
    expect(drawn()).toEqual(renamed);

    api.deleteProjectGroup.mockResolvedValue(NOTES_FIRST);
    await act(async () => { await deleteProjectGroup("work"); });
    expect(api.deleteProjectGroup).toHaveBeenCalledWith("work");
    expect(drawn()).toEqual(NOTES_FIRST);

    const made = { ...CORE, groups: [...CORE.groups, { id: "new", name: "Personal", parentId: null, position: 2, collapsed: false, color: null }] };
    api.createProjectGroup.mockResolvedValue({ groupId: "new", layout: made });
    let created!: Awaited<ReturnType<typeof createProjectGroup>>;
    await act(async () => { created = await createProjectGroup({ name: "Personal" }); });
    expect(created).toEqual({ ok: true, groupId: "new" });
    expect(drawn()).toEqual(made);
  });

  it("reports a refused create without an id", async () => {
    api.createProjectGroup.mockRejectedValue(new Error("A group needs a name."));
    let created!: Awaited<ReturnType<typeof createProjectGroup>>;
    await act(async () => { created = await createProjectGroup({ name: " " }); });
    expect(created).toEqual({ ok: false, message: "A group needs a name." });
  });
});
