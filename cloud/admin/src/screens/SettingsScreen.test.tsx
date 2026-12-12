// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, ORG, refusal, render, type } from "../test/harness";
import { SettingsScreen } from "./SettingsScreen";

afterEach(cleanup);

const nameField = () => document.querySelector<HTMLInputElement>("#settings-org-name")!;
const save = () => byText<HTMLButtonElement>("Save");

describe("settings", () => {
  it("renames the organization and reads the person again", async () => {
    const fake = new FakeCloud().on("PATCH /v1/organizations/org_1", { organization: { id: "org_1", name: "Acme Corp" } });
    const reload = vi.fn(async () => {});
    await render(<SettingsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={reload} />);
    expect(nameField().value).toBe("Acme");
    await type(nameField(), "  Acme Corp ");
    await click(save());
    expect(fake.writes().map((sent) => [sent.method, sent.path, sent.body])).toEqual([
      ["PATCH", "/v1/organizations/org_1", { name: "Acme Corp" }],
    ]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Renamed to Acme Corp.");
  });

  it("save waits for a real change, and a refusal keeps the name", async () => {
    const fake = new FakeCloud().on("PATCH /v1/organizations/org_1", refusal(502, "workos_error"));
    await render(<SettingsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={async () => {}} />);
    expect(save().disabled).toBe(true);
    expect(nameField().maxLength).toBe(100);
    await type(nameField(), "   ");
    expect(save().disabled).toBe(true);
    await type(nameField(), " Acme ");
    expect(save().disabled).toBe(true);
    await type(nameField(), "Globex");
    await click(save());
    expect(document.body.textContent).toContain("WorkOS did not answer.");
    expect(nameField().value).toBe("Globex");
    expect(fake.writes()).toHaveLength(1);
  });

  it("leaves the organization after asking, and reads the person again", async () => {
    const fake = new FakeCloud().on("POST /v1/owners/own_org1/leave", { left: true });
    const reload = vi.fn(async () => {});
    await render(<SettingsScreen api={apiFor(fake)} org={{ ...ORG, role: "org_admin" }} selfId="p_self" reload={reload} />);
    await click(byText("Leave Acme"));
    expect(fake.writes()).toHaveLength(0);
    await click(inDialog("Leave organization"));
    expect(fake.writes().map((sent) => [sent.method, sent.path])).toEqual([["POST", "/v1/owners/own_org1/leave"]]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("the only owner is told to hand over first", async () => {
    const fake = new FakeCloud().on("POST /v1/owners/own_org1/leave", refusal(409, "last_org_owner"));
    const reload = vi.fn(async () => {});
    await render(<SettingsScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={reload} />);
    expect(document.body.textContent).toContain("make someone an Owner in Members, then leave");
    await click(byText("Leave Acme"));
    await click(inDialog("Leave organization"));
    expect(document.querySelector('[data-slot="dialog-popup"]')?.textContent).toContain("Make someone else an owner first.");
    expect(reload).not.toHaveBeenCalled();
  });
});
