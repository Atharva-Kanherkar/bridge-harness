/**
 * A9: the sandbox Worker's relay page. Checks from `testing/feat-artifacts.md`
 * (A9 part 1 test plan, `frame.test.ts`). The relay's behavior in a browser is
 * covered by the Playwright suite; here, what the Worker answers.
 */
import { describe, expect, it } from "vitest";
import { FRAME_POLICY, relayDocument, relayScript } from "../../../shared/interactive/frame";
import worker, { hostOrigins } from "../src/index";

const HOST = "https://bridge-pages-staging.agentclash.dev";
const fetchFrame = (path: string, init: RequestInit = {}, hosts = HOST) => worker.fetch(new Request(`https://sandbox.example${path}`, init), { HOST_ORIGINS: hosts });

describe("the relay page", () => {
  it("answers with the D10 headers and only its hosts as ancestors", async () => {
    const response = await fetchFrame("/frame/v1");
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data: blob:; font-src 'self' data:; " +
        "connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; " +
        `frame-ancestors ${HOST}`,
      "permissions-policy": "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), bluetooth=(), interest-cohort=()",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "cross-origin",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-dns-prefetch-control": "off",
      "cache-control": "public, max-age=300",
    });
    const html = await response.text();
    expect(html).toContain(`const HOSTS=["${HOST}"];`);
    expect(html).not.toContain("Content-Security-Policy");
  });

  it("lets no one frame it when its hosts are unset or malformed, and never echoes them", async () => {
    for (const hosts of ["", "*", "javascript:alert(1)", "https://a.example; script-src *", "https://a.example/path"]) {
      const response = await fetchFrame("/frame/v1", {}, hosts);
      expect(response.headers.get("content-security-policy")).toMatch(/frame-ancestors 'none'$/);
      expect(await response.text()).toContain("const HOSTS=[];");
    }
    expect(hostOrigins(" https://a.example , http://localhost:8788,http://evil.example ")).toEqual(["https://a.example", "http://localhost:8788"]);
  });

  it("serves nothing else", async () => {
    expect((await fetchFrame("/")).status).toBe(404);
    expect((await fetchFrame("/frame/v2")).status).toBe(404);
    expect((await fetchFrame("/frame/v1/x")).status).toBe(404);
    const posted = await fetchFrame("/frame/v1", { method: "POST", body: "x" });
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET, HEAD");
    const head = await fetchFrame("/frame/v1", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("the relay script", () => {
  it("escapes its hosts so no host can close the script", () => {
    expect(relayScript(["</script><script>alert(1)</script>"])).not.toContain("</script>");
  });

  it("is the same in Bridge's srcdoc document, with the policy as a meta tag", () => {
    const doc = relayDocument(["tauri://localhost"]);
    expect(doc).toContain(`<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}">`);
    expect(doc).toContain(relayScript(["tauri://localhost"]));
  });
});
