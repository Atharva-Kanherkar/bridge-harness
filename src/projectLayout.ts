import { useSyncExternalStore } from "react";
import { bridgeApi } from "./api";
import { friendlyError } from "./errors";
import {
  arrangeProjectLayout,
  EMPTY_PROJECT_LAYOUT,
  setCollapsedInLayout,
  updateGroupInLayout,
  type ProjectWorld,
} from "./projectLayoutRules";
import type { ArrangeProjectsParams, CreateProjectGroupParams, ProjectItem, ProjectLayout } from "./protocol/generated/protocol";

export const COALESCE_MS = 250;
export const RETRY_MS = 1_000;
export const MAX_RETRY_MS = 30_000;

let layout: ProjectLayout = EMPTY_PROJECT_LAYOUT;
const listeners = new Set<() => void>();
let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let timerDue = 0;
let failedReads = 0;
let ready = false;
let unlisten: (() => void) | null = null;
let requested = 0;
let applied = 0;

function notify() {
  for (const listener of [...listeners]) listener();
}

function apply(next: ProjectLayout, sequence: number) {
  if (sequence < applied) return;
  applied = sequence;
  layout = next;
  notify();
}

function applyAnswer(next: ProjectLayout, sequence: number) {
  if (sequence < applied) return;
  ready = true;
  failedReads = 0;
  apply(next, sequence);
}

export function loadProjectLayout(): Promise<void> {
  const sequence = ++requested;
  return bridgeApi.getProjectLayout().then(result => applyAnswer(result, sequence), () => {
    if (sequence < applied || !started) return;
    scheduleLoad(Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** failedReads));
    failedReads += 1;
    if (ready) {
      ready = false;
      notify();
    }
  });
}

function scheduleLoad(delay = COALESCE_MS) {
  const due = Date.now() + delay;
  if (timer !== null) {
    if (due >= timerDue) return;
    clearTimeout(timer);
  }
  timerDue = due;
  timer = setTimeout(() => {
    timer = null;
    void loadProjectLayout();
  }, delay);
}

function start() {
  if (started) return;
  started = true;
  void loadProjectLayout();
  void bridgeApi.onProjectLayoutChanged(() => scheduleLoad()).then(off => {
    if (!started) { off(); return; }
    unlisten = off;
  }).catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function read(): ProjectLayout {
  return layout;
}

export function useProjectLayout(): ProjectLayout {
  return useSyncExternalStore(subscribe, read, read);
}

function readReady(): boolean {
  return ready;
}

export function useProjectLayoutReady(): boolean {
  return useSyncExternalStore(subscribe, readReady, readReady);
}

export type ProjectLayoutResult = { ok: true } | { ok: false; message: string };

async function change(guess: ((current: ProjectLayout) => ProjectLayout) | null, send: () => Promise<ProjectLayout>, fallback: string): Promise<ProjectLayoutResult> {
  const sequence = ++requested;
  const before = layout;
  if (guess) {
    try { apply(guess(layout), sequence); } catch { }
  }
  try {
    applyAnswer(await send(), sequence);
    return { ok: true };
  } catch (error) {
    apply(before, sequence);
    void loadProjectLayout();
    return { ok: false, message: friendlyError(error, fallback) };
  }
}

export async function arrangeProjects(params: ArrangeProjectsParams, world: ProjectWorld): Promise<ProjectLayoutResult> {
  if (!ready) return { ok: false, message: "Bridge hasn't read your project groups yet. Try again in a moment." };
  return change(current => arrangeProjectLayout(current, params, world), () => bridgeApi.arrangeProjects(params), "Couldn't move that.");
}

export function setProjectCollapsed(item: ProjectItem, collapsed: boolean): Promise<ProjectLayoutResult> {
  const anything: ProjectWorld = { projectExists: () => true, workspaceProject: () => null };
  return change(current => setCollapsedInLayout(current, item, collapsed, anything), () => bridgeApi.setProjectCollapsed({ item, collapsed }), "Couldn't fold that.");
}

export function renameProjectGroup(id: string, name: string): Promise<ProjectLayoutResult> {
  return change(current => updateGroupInLayout(current, { id, name }), () => bridgeApi.updateProjectGroup({ id, name }), "Couldn't rename the group.");
}

export function deleteProjectGroup(id: string): Promise<ProjectLayoutResult> {
  return change(null, () => bridgeApi.deleteProjectGroup(id), "Couldn't delete the group.");
}

export type CreateGroupResult = { ok: true; groupId: string } | { ok: false; message: string };

export async function createProjectGroup(params: CreateProjectGroupParams): Promise<CreateGroupResult> {
  let groupId = "";
  const result = await change(null, async () => {
    const answer = await bridgeApi.createProjectGroup(params);
    groupId = answer.groupId;
    return answer.layout;
  }, "Couldn't make the group.");
  return result.ok ? { ok: true, groupId } : result;
}

export function resetProjectLayoutStore(): void {
  layout = EMPTY_PROJECT_LAYOUT;
  listeners.clear();
  started = false;
  unlisten?.();
  unlisten = null;
  if (timer !== null) clearTimeout(timer);
  timer = null;
  timerDue = 0;
  failedReads = 0;
  ready = false;
  requested = 0;
  applied = 0;
}
