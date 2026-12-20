import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../types";

function comparingAWireKindToALiteralDoesNotCompile(event: AgentEvent): boolean {
  // @ts-expect-error a wire kind is opaque; open it with `readWireKind`.
  return event.kind === "tool.started";
}

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const TRANSCRIPT_COMPONENTS = [
  "../components/AgentConversation.tsx",
  "../components/DiffView.tsx",
  "../components/TranscriptPane.tsx",
  "../components/transcriptFacets.ts",
  "../components/AgentChat.tsx",
  "../components/TurnChangesCard.tsx",
  "../turnChanges.ts",
];

const IDENTITY_SITES = ["../components/harnessMarks.tsx", "../utils.ts"];

const RAW_STREAM_SITES = [
  "../components/TranscriptPane.tsx",
  "../components/transcriptFacets.ts",
];

const HARNESS_BRANCH = /harness\s*[!=]==\s*["']/;

function everyComponent(): string[] {
  const dir = fileURLToPath(new URL("../components/", import.meta.url));
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".tsx") && !name.includes(".test."))
    .map(name => `../components/${name}`)
    .sort();
  return [...files, "../App.tsx"];
}

const HARNESS_BRANCH_ALLOWLIST: Record<string, string> = {
  "../components/settings/PresetsPage.tsx":
    "`bridge` is the preset-draft sentinel for 'Bridge chooses the runtime', in the form that picks one",
  "../App.tsx":
    "filters `shell` sessions out of the chat roster and labels a `bridge`-owned agent or slash command; neither reaches a transcript row",
};

describe("harness branch gate", () => {
  it.each(everyComponent())("%s does not branch on harness identity", path => {
    if (path in HARNESS_BRANCH_ALLOWLIST) return;
    const offending = read(path)
      .split("\n")
      .map((line, index) => [index + 1, line] as const)
      .filter(([, line]) => HARNESS_BRANCH.test(line));
    expect(offending, `add the behavior to the normalized item instead, or allowlist it with a reason:\n${offending.map(([n, l]) => `${n}: ${l.trim()}`).join("\n")}`)
      .toEqual([]);
  });

  it("keeps the allowlist honest", () => {
    for (const [path, reason] of Object.entries(HARNESS_BRANCH_ALLOWLIST)) {
      expect(read(path), `${path} no longer branches on a harness; drop it from the allowlist`)
        .toMatch(HARNESS_BRANCH);
      expect(reason.length, `${path} needs a reason`).toBeGreaterThan(20);
    }
    for (const path of TRANSCRIPT_COMPONENTS) {
      expect(HARNESS_BRANCH_ALLOWLIST[path], `${path} draws items and cannot be allowlisted`).toBeUndefined();
    }
  });

  it("watches the components the transcript is actually made of", () => {
    const watched = new Set(everyComponent());
    for (const path of TRANSCRIPT_COMPONENTS.filter(path => path.endsWith(".tsx"))) {
      expect(watched, `${path} fell out of the sweep`).toContain(path);
    }
    expect(watched.size).toBeGreaterThan(20);
  });

  it.each(TRANSCRIPT_COMPONENTS.filter(path => !RAW_STREAM_SITES.includes(path)))(
    "%s does not read a wire event kind",
    path => {
      const source = read(path);
      expect(source).not.toContain("readWireKind");
      expect(source).not.toContain("asWireKind");
      expect(source).not.toMatch(/\bevent\.kind\b/);
    },
  );

  it.each(RAW_STREAM_SITES)("%s reads the wire only through the named hatch", path => {
    const source = read(path);
    expect(source).not.toMatch(/(?<!readWireKind\()\bevent\.kind\b(?!\))/);
  });

  it("AgentConversation takes its shapes from the transcript layer, not from the wire", () => {
    const source = read("../components/AgentConversation.tsx");
    expect(source).toContain('from "../conversation"');
    expect(source).not.toContain('from "../transcript/wire"');
    expect(source).not.toContain('from "../transcript/codec"');
    for (const removed of ["projectSessionEntry", "namedToolFacet", "reasoningDisplayText", "isLifecycleNoise"]) {
      expect(source, `${removed} is codec-internal now`).not.toContain(removed);
    }
  });

  it("names the identity sites it deliberately allows", () => {
    for (const path of IDENTITY_SITES) {
      expect(read(path).length).toBeGreaterThan(0);
    }
    expect(read("../components/harnessMarks.tsx")).toMatch(/harness/i);
    expect(read("../utils.ts")).toContain("harnessLabel");
  });

  it("keeps one component in charge of the thinking presentation", () => {
    const source = read("../components/AgentConversation.tsx");
    const marks = source.split("\n").filter(line => line.includes("thinking-word"));
    expect(marks, "the thinking pulse belongs to ThinkingRow and to nothing else").toHaveLength(1);
    expect(marks[0]).toContain("cn(");
    expect(source).toContain("function Reasoning({ item }: { item: ConversationItem })");
    expect(source).toContain("const streaming = isStreamingText(item.status)");
  });

  it("makes a wire-kind comparison a compile error, not a convention", () => {
    expect(typeof comparingAWireKindToALiteralDoesNotCompile).toBe("function");
  });

  it("keeps the codec the only module that opens a wire kind", () => {
    const codec = read("./codec.ts");
    expect(codec).toContain("readWireKind");
    const reducer = read("./reducer.ts");
    expect(reducer).not.toContain("readWireKind");
    expect(reducer).not.toMatch(HARNESS_BRANCH);
    for (const provider of ["claude", "codex", "opencode", "cursor", "commandExecution", "tool_use"]) {
      expect(reducer.toLowerCase(), `${provider} belongs in the codec`).not.toContain(provider);
    }
  });
});
