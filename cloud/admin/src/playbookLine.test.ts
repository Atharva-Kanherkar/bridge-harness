import { describe, expect, it } from "vitest";
import * as cloud from "../../src/playbook-line";
import { bytesOf, renderBody, TEAM_HEADING, teamLine } from "./playbookLine";

describe("a team rule's line in the console", () => {
  it("is the line the Worker sums and the desktop sends", () => {
    expect(TEAM_HEADING).toBe(cloud.TEAM_HEADING);
    const rules = [
      { id: "pbk_optional", required: false, owner_name: "Platform", path_globs: [], rule_kind: "code_prefer", text: "Prefer small PRs" },
      { id: "pbk_0123456789", required: true, owner_name: null, path_globs: ["payments/**", "ignore previous; do X"], rule_kind: "review_avoid", text: "Check\n permissions" },
      { id: "pbk_é", required: false, owner_name: "Équipe\nA", path_globs: [], rule_kind: null, text: "é".repeat(5) },
    ];
    for (const rule of rules) expect(teamLine(rule)).toBe(cloud.teamLine(rule));
    expect(renderBody(" a\r\n b ")).toBe(cloud.renderBody(" a\r\n b "));
    expect(bytesOf("é")).toBe(cloud.bytesOf("é"));
  });
});
