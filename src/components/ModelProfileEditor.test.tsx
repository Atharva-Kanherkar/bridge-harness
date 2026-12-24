// A worker's effort choices are the ones its model accepts.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AdapterDescriptor, ModelProfileDraft } from "../types";
import { ModelProfileEditor } from "./ModelProfileEditor";

vi.mock("@/components/ui/select", () => ({
  SelectField: ({ label, options }: { label: string; options: { value: string }[] }) =>
    <output>{`${label}=${options.map(option => option.value).join(",")};`}</output>,
}));

const model = (id: string, supportedEffortLevels: string[]) =>
  ({ id, label: id, tier: "standard", available: true, compatible: true, lifecycle: "stable", supportedEffortLevels });
const adapters = [{
  id: "antigravity-acp", label: "Antigravity", available: true, authState: "signed_in", capabilities: [],
  models: [model("carbon", ["low", "medium", "high"]), model("plain", [])],
}] as unknown as AdapterDescriptor[];

function render(modelId: string): string {
  const profile = { purpose: "implementer", provider: "antigravity-acp", model: modelId, effort: "medium", selectionMode: "pinned", pinned: true, learningEnabled: false } as unknown as ModelProfileDraft;
  return renderToStaticMarkup(<ModelProfileEditor profiles={[profile]} adapters={adapters} onChange={() => undefined} />);
}

describe("worker reasoning effort", () => {
  it("offers only the levels the model lists", () => {
    expect(render("carbon")).toContain("Reasoning effort=low,medium,high;");
  });

  it("is hidden for a model without levels", () => {
    expect(render("plain")).not.toContain("Reasoning effort");
  });

  it("offers every level for a model no catalog lists", () => {
    expect(render("gone")).toContain("Reasoning effort=low,medium,high,xhigh;");
  });
});
