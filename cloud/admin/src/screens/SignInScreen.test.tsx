// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFor, byText, cleanup, click, FakeCloud, noReload, ORG, render } from "../test/harness";
import { SignInScreen, UNAVAILABLE } from "./SignInScreen";

afterEach(async () => {
  await cleanup();
  vi.restoreAllMocks();
});

describe("sign-in and directory", () => {
  it("shows domains and connection states, and opens each portal link once in a new tab", async () => {
    const fake = new FakeCloud()
      .on("GET /v1/organizations/org_1/sign_in", {
        domains: [
          { domain: "acme.test", verified: true },
          { domain: "acme-labs.test", verified: false },
        ],
        connections: [{ type: "OktaSAML", state: "active", name: "Okta" }],
        directories: [],
      })
      .on("POST /v1/organizations/org_1/admin_portal", (sent) => ({
        link: `https://setup.workos.test/${(sent.body as { intent: string }).intent}`,
      }));
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const host = await render(<SignInScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent).toContain("acme.testVerified");
    expect(host.textContent).toContain("acme-labs.testNot verified");
    expect(host.textContent).toContain("OktaOktaSAMLactive");
    expect(host.textContent).toContain("No directory connected.");
    for (const [label, intent] of [
      ["Set up single sign-on", "sso"],
      ["Set up directory sync", "dsync"],
      ["Verify a domain", "domain_verification"],
    ]) {
      await click(byText(label));
      expect(open).toHaveBeenLastCalledWith(`https://setup.workos.test/${intent}`, "_blank", "noopener,noreferrer");
      // A blocked tab cannot be detected, so the link is always there to click.
      const fallback = host.querySelector<HTMLAnchorElement>('[role="status"] a');
      expect(fallback?.href).toBe(`https://setup.workos.test/${intent}`);
      expect(fallback?.target).toBe("_blank");
      expect(fallback?.rel).toBe("noopener noreferrer");
    }
    expect(fake.writes().map((sent) => sent.body)).toEqual([
      { intent: "sso" },
      { intent: "dsync" },
      { intent: "domain_verification" },
    ]);
  });

  it("says when WorkOS did not report the status", async () => {
    const fake = new FakeCloud().on("GET /v1/organizations/org_1/sign_in", { domains: [], connections: null, directories: null });
    const host = await render(<SignInScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);
    expect(host.textContent?.split(UNAVAILABLE)).toHaveLength(3);
  });
});
