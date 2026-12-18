export const DRAWING_FENCE = "excalidraw";

export interface StoredElement {
  id: string;
  type: string;
  version?: number;
  isDeleted?: boolean;
  [key: string]: unknown;
}

export interface SceneFile {
  type?: string;
  version?: number;
  source?: string;
  elements: StoredElement[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
}

export type ConvertSkeletons = (skeletons: StoredElement[], opts: { regenerateIds: boolean }) => readonly StoredElement[];

export const emptyScene = (): SceneFile => ({ type: "excalidraw", version: 2, source: "bridge", elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} });

export const newDrawingBody = () => serializeScene([], emptyScene().appState);

export function parseScene(body: string): SceneFile | null {
  if (!body.trim()) return emptyScene();
  try {
    const value: unknown = JSON.parse(body);
    if (Array.isArray(value)) return { ...emptyScene(), elements: value.filter(isElement) };
    if (value && typeof value === "object" && Array.isArray((value as SceneFile).elements)) {
      const scene = value as SceneFile;
      return { ...scene, elements: scene.elements.filter(isElement) };
    }
  } catch { }
  return null;
}

const isElement = (value: unknown): value is StoredElement =>
  !!value && typeof value === "object" && typeof (value as StoredElement).id === "string" && typeof (value as StoredElement).type === "string";

export const isWhole = (element: StoredElement) => typeof element.version === "number";

function skeletonRefs(element: StoredElement): string[] {
  const ends = [element.start, element.end] as ({ id?: unknown } | undefined)[];
  return ends.map(end => end?.id).filter((id): id is string => typeof id === "string");
}

export function completeScene(scene: SceneFile, convert: ConvertSkeletons): StoredElement[] {
  const elements = scene.elements.filter(element => !element.isDeleted);
  const skeletons = elements.filter(element => !isWhole(element));
  if (!skeletons.length) return elements;
  const byId = new Map(elements.map(element => [element.id, element]));
  const leaned = new Set(skeletons.flatMap(skeletonRefs).filter(id => byId.has(id) && isWhole(byId.get(id)!)));
  const batch = elements.filter(element => !isWhole(element) || leaned.has(element.id));
  const converted = convert(batch, { regenerateIds: false });
  const renamed = new Map<string, string>();
  for (const element of converted) {
    if (!byId.has(element.id) && element.type === "text" && typeof element.containerId === "string") renamed.set(element.id, `${element.containerId}~label`);
  }
  const made = new Map<string, StoredElement>();
  const labels = new Map<string, StoredElement>();
  const extra: StoredElement[] = [];
  for (const raw of converted) {
    const element = renamed.size ? renameRefs(raw, renamed) : raw;
    if (byId.has(element.id)) made.set(element.id, element);
    else if (element.type === "text" && typeof element.containerId === "string") labels.set(element.containerId, element);
    else extra.push(element);
  }
  const out: StoredElement[] = [];
  for (const element of elements) {
    out.push(made.get(element.id) ?? element);
    const label = labels.get(element.id);
    if (label) out.push(label);
  }
  return repairBindings([...out, ...extra]);
}

function renameRefs(element: StoredElement, renamed: Map<string, string>): StoredElement {
  const id = renamed.get(element.id) ?? element.id;
  const bound = element.boundElements as { id: string; type: string }[] | null | undefined;
  return { ...element, id, ...(bound ? { boundElements: bound.map(entry => ({ ...entry, id: renamed.get(entry.id) ?? entry.id })) } : {}) };
}

export function repairBindings(elements: StoredElement[]): StoredElement[] {
  const ids = new Set(elements.map(element => element.id));
  const wanted = new Map<string, { id: string; type: string }[]>();
  const want = (target: string, entry: { id: string; type: string }) => {
    if (!ids.has(target)) return;
    const list = wanted.get(target) ?? [];
    if (!list.some(item => item.id === entry.id)) list.push(entry);
    wanted.set(target, list);
  };
  for (const element of elements) {
    for (const key of ["startBinding", "endBinding"] as const) {
      const target = (element[key] as { elementId?: string } | null | undefined)?.elementId;
      if (target) want(target, { id: element.id, type: "arrow" });
    }
    if (element.type === "text" && typeof element.containerId === "string") want(element.containerId, { id: element.id, type: "text" });
  }
  return elements.map(element => {
    const own = ((element.boundElements as { id: string; type: string }[] | null | undefined) ?? []).filter(entry => ids.has(entry.id));
    const add = (wanted.get(element.id) ?? []).filter(entry => !own.some(item => item.id === entry.id));
    const bindings = Object.fromEntries((["startBinding", "endBinding"] as const)
      .filter(key => { const target = (element[key] as { elementId?: string } | null | undefined)?.elementId; return target && !ids.has(target); })
      .map(key => [key, null]));
    const bound = [...own, ...add];
    const changed = add.length || own.length !== ((element.boundElements as unknown[] | null | undefined)?.length ?? 0) || Object.keys(bindings).length;
    return changed ? { ...element, ...bindings, boundElements: bound.length ? bound : null } : element;
  });
}

const same = (a: StoredElement | undefined, b: StoredElement | undefined) => JSON.stringify(a) === JSON.stringify(b);

export function mergeScenes(base: { stored: StoredElement[]; complete: StoredElement[] }, local: StoredElement[], remote: { stored: StoredElement[]; complete: StoredElement[] }): StoredElement[] {
  const baseStored = new Map(base.stored.map(element => [element.id, element]));
  const baseVersion = new Map(base.complete.map(element => [element.id, element.version]));
  const remoteStored = new Map(remote.stored.map(element => [element.id, element]));
  const remoteComplete = new Map(remote.complete.map(element => [element.id, element]));
  const localById = new Map(local.filter(element => !element.isDeleted).map(element => [element.id, element]));
  const owner = (element: StoredElement | undefined) => typeof element?.containerId === "string" ? element.containerId : element?.id;
  const remoteChanged = (id: string) => {
    const element = remoteComplete.get(id) ?? base.complete.find(item => item.id === id);
    const key = owner(element) ?? id;
    return !same(baseStored.get(key), remoteStored.get(key));
  };
  const localChanged = (id: string) => {
    const element = localById.get(id);
    return !element || element.version !== baseVersion.get(id);
  };
  const out: StoredElement[] = [];
  const seen = new Set<string>();
  const take = (element: StoredElement) => { if (!seen.has(element.id)) { seen.add(element.id); out.push(element); } };
  for (const element of local) {
    if (element.isDeleted) continue;
    const id = element.id;
    const inBase = baseVersion.has(id);
    const inRemote = remoteComplete.has(id);
    if (!inBase) take(element);
    else if (inRemote) take(remoteChanged(id) && !localChanged(id) ? remoteComplete.get(id)! : element);
    else if (localChanged(id)) take(element);
  }
  for (const element of remote.complete) if (!baseVersion.has(element.id)) take(element);
  return repairBindings(out);
}

export function serializeScene(elements: readonly StoredElement[], appState: Record<string, unknown> = {}, files: Record<string, unknown> = {}): string {
  const head = `{"type":"excalidraw","version":2,"source":"bridge","elements":[`;
  const live = elements.filter(element => !element.isDeleted);
  const body = live.length ? `\n${live.map(element => JSON.stringify(element)).join(",\n")}\n]` : "]";
  return `${head}${body},"appState":${JSON.stringify(appState)},"files":${JSON.stringify(files)}}`;
}

export function keptAppState(appState: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const key of ["viewBackgroundColor", "gridSize", "gridStep", "gridModeEnabled"]) if (appState[key] !== undefined) kept[key] = appState[key];
  return kept;
}

export function keptFiles(elements: readonly StoredElement[], files: Record<string, unknown>): Record<string, unknown> {
  const used = new Set(elements.filter(element => !element.isDeleted && element.type === "image").map(element => element.fileId));
  return Object.fromEntries(Object.entries(files).filter(([id]) => used.has(id)));
}

export function markDrawings(markdown: string): string {
  let index = 0;
  return markdown.replace(/^( {0,3})(`{3,}|~{3,})[ \t]*excalidraw\b[^\n]*\n([\s\S]*?)(?:^ {0,3}\2[`~]*[ \t]*$|(?![\s\S]))/gim, (whole, indent: string, fence: string) => {
    const number = ++index;
    const closed = /\n {0,3}[`~]{3,}[ \t]*$/.test(whole);
    return `${indent}${fence}excalidraw\n[drawing ${number}: call notes_read on this page to see it described; change it with notes_draw, never notes_edit]\n${closed ? `${indent}${fence}` : ""}`;
  });
}
