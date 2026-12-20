import type { ResolveReferenceResult } from "./protocol/generated/protocol";

export const REFERENCE_TOKEN = /(?:@session:[a-zA-Z0-9_-]+|\bbrio_[0-9a-f]{8})\b/g;

export function toPublicAlias(sessionId: string): string {
  return `brio_${sessionId.replace(/-/g, "").slice(0, 8)}`;
}

export function mentionToken(sessionId: string): string {
  return `@session:${toPublicAlias(sessionId)}`;
}

export function insertMention(draft: string, sessionId: string): string {
  const token = mentionToken(sessionId);
  if (draft.includes(token)) return draft;
  const lead = draft.length === 0 || /\s$/.test(draft) ? "" : " ";
  return `${draft}${lead}${token} `;
}

export function removeReferenceToken(draft: string, token: string): string {
  let out = draft;
  let at = out.indexOf(token);
  while (at >= 0) {
    let start = at;
    let end = at + token.length;
    if (out[end] === " ") end += 1;
    else if (start > 0 && out[start - 1] === " ") start -= 1;
    out = out.slice(0, start) + out.slice(end);
    at = out.indexOf(token);
  }
  return out;
}

export function findReferences(text: string): string[] {
  const unique = new Set<string>();
  for (const match of text.matchAll(REFERENCE_TOKEN)) unique.add(match[0]);
  return [...unique];
}

export function referenceAlias(token: string): string {
  const bare = token.replace(/^@session:/, "");
  return bare.startsWith("brio_") ? bare : toPublicAlias(bare);
}

function shortId(id: string | undefined): string {
  return (id ?? "").slice(0, 8) || "unknown";
}

export type ReferenceChipModel = {
  token: string;
  alias: string;
  resolved: ResolveReferenceResult;
};

export function chipSummary(reference: ResolveReferenceResult): string {
  switch (reference.kind) {
    case "session":
      return reference.label;
    case "entry":
      return reference.summary || `entry ${shortId(reference.entryId)}`;
    case "unknown":
      return "Unknown reference";
  }
}

export function chipDetail(reference: ResolveReferenceResult): string {
  switch (reference.kind) {
    case "session":
      return `${reference.harness}${reference.parentSessionId ? " · fork" : ""} · history attaches on send`;
    case "entry":
      return `${reference.entryKind} #${reference.sequence} · attaches on send`;
    case "unknown":
      return "no such chat — sent as plain text";
  }
}