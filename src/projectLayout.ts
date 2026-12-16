// The project layout as core keeps it: the groups a person sorts projects
// into and where each project, plain folder and checkout sits. One
// module-level store, so the rail and the Projects screen read the same tree.
//
// Core owns the truth. This store reads `workspaces/get_project_layout`,
// rereads on `workspaces/project_layout_changed` (a burst collapses into one
// read), and keeps only the newest answer. A move, fold or rename shows at
// once, then keeps what core answers; a refused one reads core's layout
// again, so the tree never stays in a state core did not keep. The pure
// shape of the tree lives in `projectTree.ts`.
//
// A move sends a container's whole order as it is on screen. One made from a
// layout that never loaded would take every project out of its group, so
// moves wait until core's layout is the one on screen.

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
/** A failed read is tried again after this long, doubling up to the most. */
export const RETRY_MS = 1_000;
export const MAX_RETRY_MS = 30_000;

let layout: ProjectLayout = EMPTY_PROJECT_LAYOUT;
const listeners = new Set<() => void>();
let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
/** When `timer` fires, so a hint can bring a distant retry forward. */
let timerDue = 0;
let failedReads = 0;
/** What is on screen came from core, and no later read has failed. */
let ready = false;
let unlisten: (() => void) | null = null;
/** Every read and change takes the next number; an answer older than the
 *  newest one applied is dropped. */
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

/** Keep core's answer, unless something newer is already on screen. */
function applyAnswer(next: ProjectLayout, sequence: number) {
  if (sequence < applied) return;
  ready = true;
  failedReads = 0;
  apply(next, sequence);
}

/** Read the layout now. A failed read keeps what is on screen, turns moves
 *  off and tries again. */
export function loadProjectLayout(): Promise<void> {
  const sequence = ++requested;
  return bridgeApi.getProjectLayout().then(result => applyAnswer(result, sequence), () => {
    // A newer answer has landed: this read no longer matters.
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

/** Whether core's layout is on screen, so a move can be made from it. */
export function useProjectLayoutReady(): boolean {
  return useSyncExternalStore(subscribe, readReady, readReady);
}

export type ProjectLayoutResult = { ok: true } | { ok: false; message: string };

/**
 * Change the layout: show `guess` (when the rules can make one) at once, then
 * keep core's answer. A refusal undoes the guess unless something newer has
 * landed, and asks core again; if that read fails too, the tree is back where
 * it was.
 */
async function change(guess: ((current: ProjectLayout) => ProjectLayout) | null, send: () => Promise<ProjectLayout>, fallback: string): Promise<ProjectLayoutResult> {
  const sequence = ++requested;
  const before = layout;
  if (guess) {
    // A guess the rules refuse is not shown: core decides, and will say why.
    try { apply(guess(layout), sequence); } catch { /* core answers below */ }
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

/** Put items first in a container. `world` tells the guess which workspaces
 *  are checkouts and which are plain folders. Refused until core's layout is
 *  on screen. */
export async function arrangeProjects(params: ArrangeProjectsParams, world: ProjectWorld): Promise<ProjectLayoutResult> {
  if (!ready) return { ok: false, message: "Bridge hasn't read your project groups yet. Try again in a moment." };
  return change(current => arrangeProjectLayout(current, params, world), () => bridgeApi.arrangeProjects(params), "Couldn't move that.");
}

/** Fold or unfold a group, project or workspace. */
export function setProjectCollapsed(item: ProjectItem, collapsed: boolean): Promise<ProjectLayoutResult> {
  // Folding asks nothing about the world: anything shown can be folded.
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

/** Make a group. Its id is core's, so nothing shows until core answers. */
export async function createProjectGroup(params: CreateProjectGroupParams): Promise<CreateGroupResult> {
  let groupId = "";
  const result = await change(null, async () => {
    const answer = await bridgeApi.createProjectGroup(params);
    groupId = answer.groupId;
    return answer.layout;
  }, "Couldn't make the group.");
  return result.ok ? { ok: true, groupId } : result;
}

/** Tests start from an empty, unstarted store. */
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
