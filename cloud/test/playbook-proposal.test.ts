import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkProposal, judgeProposal, type ProposalContext } from "../src/playbook-proposal";

interface Case {
  name: string;
  proposal: unknown;
  shape_ok: boolean;
  none?: boolean;
  ok?: boolean;
  kind?: string | null;
}

const fixture = JSON.parse(env.PLAYBOOK_VALIDATOR_CASES) as { context: ProposalContext; cases: Case[] };

describe("playbook proposal check (shared cases)", () => {
  it("has cases for every refusal kind", () => {
    const kinds = new Set(fixture.cases.map((item) => item.kind).filter(Boolean));
    expect([...kinds].toSorted()).toEqual(["copied", "email", "install", "label", "person", "secret", "shell", "url"]);
  });

  for (const item of fixture.cases) {
    it(item.name, () => {
      const checked = checkProposal(item.proposal);
      expect("error" in checked, JSON.stringify(checked)).toBe(!item.shape_ok);
      if (!item.shape_ok) return;
      if (item.none) {
        expect("none" in checked).toBe(true);
        return;
      }
      if (!("proposal" in checked)) throw new Error("expected a proposal");
      const verdict = judgeProposal(checked.proposal, fixture.context);
      expect({ ok: verdict.ok, kind: verdict.kind }).toEqual({ ok: item.ok, kind: item.kind ?? null });
      // A checked proposal checks the same again.
      expect(checkProposal(JSON.parse(JSON.stringify({ ...checked.proposal, replaces: checked.proposal.replaces ?? undefined, primary_metric: checked.proposal.primary_metric ?? undefined })))).toEqual(checked);
    });
  }
});
