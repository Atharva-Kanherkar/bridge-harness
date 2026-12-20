export interface TreeNode {
  name: string;
  path: string;
  children?: TreeNode[];
}

export function buildFileTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", children: [] };
  for (const path of paths) {
    const segments = path.split("/").filter(Boolean);
    if (!segments.length) continue;
    const folderOnly = path.endsWith("/");
    let node = root;
    segments.forEach((segment, index) => {
      const isLeaf = index === segments.length - 1 && !folderOnly;
      const childPath = segments.slice(0, index + 1).join("/");
      const children = node.children ?? (node.children = []);
      let next = children.find(child => child.name === segment && !child.children === isLeaf);
      if (!next) {
        next = isLeaf ? { name: segment, path: childPath } : { name: segment, path: childPath, children: [] };
        children.push(next);
      }
      node = next;
    });
  }
  sortTree(root.children ?? []);
  return root.children ?? [];
}

function sortTree(nodes: TreeNode[]): void {
  nodes.sort((a, b) => {
    const aDir = a.children ? 0 : 1;
    const bDir = b.children ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  for (const node of nodes) if (node.children) sortTree(node.children);
}

export function collapseChains(nodes: TreeNode[]): TreeNode[] {
  return nodes.map(node => {
    if (!node.children) return node;
    let current = node;
    let name = node.name;
    while (current.children?.length === 1 && current.children[0].children) {
      current = current.children[0];
      name = `${name}/${current.name}`;
    }
    return { name, path: current.path, children: collapseChains(current.children ?? []) };
  });
}

export function ancestorPaths(path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  segments.pop();
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
}

function fuzzyScore(path: string, query: string): number {
  const haystack = path.toLowerCase();
  const needle = query.toLowerCase();
  if (!needle) return 1;
  const base = haystack.slice(haystack.lastIndexOf("/") + 1);
  const baseHit = base.indexOf(needle);
  if (baseHit === 0) return 1000 - path.length;
  if (baseHit > 0) return 800 - path.length;
  const pathHit = haystack.indexOf(needle);
  if (pathHit >= 0) return 600 - path.length;
  let index = 0;
  let last = -1;
  let gaps = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, index);
    if (found < 0) return 0;
    if (last >= 0) gaps += found - last - 1;
    last = found;
    index = found + 1;
  }
  return Math.max(1, 400 - gaps - path.length);
}

export function rankPaths(paths: string[], query: string, limit = 50): string[] {
  const trimmed = query.trim();
  if (!trimmed) return paths.slice(0, limit);
  return paths
    .map(path => ({ path, score: fuzzyScore(path, trimmed) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map(entry => entry.path);
}
