import type { Candidate, Facts, FindingSettings } from "./types";

/** An MCP server most calls to fail, for more than one person: the server or its sign-in, not one Mac. */
export function toolFailing(facts: Facts, settings: FindingSettings): Candidate[] {
  const servers = new Map<string, { calls: number; failures: number; people: Set<string> }>();
  for (const row of facts.tools) {
    const server = servers.get(row.server) ?? { calls: 0, failures: 0, people: new Set<string>() };
    server.calls += row.outcomes;
    server.failures += row.failures;
    if (row.failures > 0) server.people.add(row.person_id);
    servers.set(row.server, server);
  }
  return [...servers].flatMap(([name, { calls, failures, people }]): Candidate[] => {
    if (calls < settings.tool_min_calls || people.size < settings.tool_people) return [];
    if (failures * 100 < calls * settings.tool_fail_percent) return [];
    return [
      {
        detector: "tool_failing",
        severity: "medium",
        scope_kind: "tool",
        scope_id: name,
        person_id: null,
        harness: "",
        evidence: { calls, failures, people: people.size },
      },
    ];
  });
}
