export type GreetingPart = { text: string; kind: "text" | "project" };

export interface Greeting {
  headline: string;
  parts: GreetingPart[];
}

export function welcomeHeadline(project?: string | null): Greeting {
  const named = project?.trim();
  if (!named) return { headline: "What should we build?", parts: [{ text: "What should we build?", kind: "text" }] };
  return {
    headline: `What should we build in ${named}?`,
    parts: [
      { text: "What should we build in ", kind: "text" },
      { text: named, kind: "project" },
      { text: "?", kind: "text" },
    ],
  };
}

const PROJECT_LINES: string[] = [
  "What should we build in {project}?",
  "Which bug is quietly haunting {project}?",
  "What would make you proud of {project}?",
  "Point me at the messiest file in {project}.",
  "Which TODO has waited too long in {project}?",
  "What's the 10x version of {project}?",
  "Let's delete some dead code in {project}.",
  "Where are the sharp edges in {project}?",
  "What's the boldest idea for {project}?",
  "Which test is missing from {project}?",
  "Tell me what's slowing down {project}.",
  "What would users love in {project}?",
  "Which flaky test dies today in {project}?",
  "What's the next chapter for {project}?",
  "One small diff to a better {project}.",
  "What's worth shipping today in {project}?",
];

export function projectGreetingLines(project?: string | null): GreetingPart[][] {
  const named = project?.trim();
  if (!named) return [];
  return PROJECT_LINES.map(template => {
    const [before, after] = template.split("{project}");
    return [
      { text: before, kind: "text" as const },
      { text: named, kind: "project" as const },
      ...(after ? [{ text: after, kind: "text" as const }] : []),
    ];
  });
}
