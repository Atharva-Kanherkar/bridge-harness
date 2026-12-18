export type PatchLineKind = "hunk" | "add" | "del" | "context" | "meta";

export type PatchLine = {
  text: string;
  kind: PatchLineKind;
  oldLine?: number;
  newLine?: number;
};

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parsePatch(patch: string): PatchLine[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  return patch.split("\n").map((text): PatchLine => {
    const hunk = HUNK.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      inHunk = true;
      return { text, kind: "hunk" };
    }
    if (!inHunk || text.startsWith("\\")) return { text, kind: "meta" };
    if (text.startsWith("+")) return { text, kind: "add", newLine: newLine++ };
    if (text.startsWith("-")) return { text, kind: "del", oldLine: oldLine++ };
    return { text, kind: "context", oldLine: oldLine++, newLine: newLine++ };
  });
}

export function commentAnchor(line: PatchLine): { line: number; side: "left" | "right" } | null {
  if (line.kind === "del" && line.oldLine !== undefined) return { line: line.oldLine, side: "left" };
  if ((line.kind === "add" || line.kind === "context") && line.newLine !== undefined) return { line: line.newLine, side: "right" };
  return null;
}

export function hunkTail(hunk: string, count = 4): PatchLine[] {
  const lines = parsePatch(hunk);
  const body = lines.filter(line => line.kind !== "hunk" && line.kind !== "meta");
  return body.slice(-count);
}
