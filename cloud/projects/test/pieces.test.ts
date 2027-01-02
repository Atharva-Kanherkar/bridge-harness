import { exportPKCS8, generateKeyPair, importPKCS8 } from "jose";
import { describe, expect, it } from "vitest";
import bridge from "../src/computer/bridge.py.txt";
import prepare from "../src/computer/prepare.sh.txt";
import { readState, seal, signState, textToBase64, unseal } from "../src/crypto";
import { fromComputer } from "../src/chat-lines";
import { toPkcs8 } from "../src/github";
import { begin, moved } from "../src/progress";
import { carryOnPrompt, failedBuildPrompt, firstPrompt, givenPrompt, refusedPrompt } from "../src/prompts";
import { checkPullRequest, mediaSection, type PullRequest } from "../src/pull-request";
import { keyIn, redact } from "../src/redact";
import { parseSetup, shellExports } from "../src/setup";
import { networkRules } from "../src/sites";
import { parseSite } from "../../../shared/cloud-projects/site";
import { PNG, pkcs1, SETUP } from "./world";

const SECRET = btoa("0123456789abcdef0123456789abcdef");

const file = (path: string, text = "hello", more = {}) => ({ path, mode: "100644", status: "M", data: textToBase64(text), ...more });

describe("stored secrets", () => {
  it("opens only for the project and the name it was stored under", async () => {
    const sealed = await seal(SECRET, "p1", "TOKEN", "value");
    expect(sealed).not.toContain(btoa("value"));
    expect(await unseal(SECRET, "p1", "TOKEN", sealed)).toBe("value");
    await expect(unseal(SECRET, "p2", "TOKEN", sealed)).rejects.toThrow();
    await expect(unseal(SECRET, "p1", "OTHER", sealed)).rejects.toThrow();
  });

  it("stores nothing without a full-length secret", async () => {
    await expect(seal(undefined, "p1", "TOKEN", "value")).rejects.toMatchObject({ code: "keys_unavailable" });
    await expect(seal(btoa("short"), "p1", "TOKEN", "value")).rejects.toMatchObject({ code: "keys_unavailable" });
  });

  it("reads back only a state it signed, in time and for the same purpose", async () => {
    const state = await signState(SECRET, "github", { person: "a" }, 1_000, 0);
    expect(await readState(SECRET, "github", state, 500)).toMatchObject({ person: "a" });
    expect(await readState(SECRET, "github", state, 1_500)).toBeNull();
    expect(await readState(SECRET, "other", state, 500)).toBeNull();
    const [, mac] = state.split(".");
    expect(await readState(SECRET, "github", `${btoa('{"person":"b","exp":9999}').replace(/=/g, "")}.${mac}`, 500)).toBeNull();
    for (const bad of [null, "", "a.b", "a.b.c"]) expect(await readState(SECRET, "github", bad, 500)).toBeNull();
  });

  it("reads the key format GitHub hands out", async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const converted = toPkcs8(pkcs1(pem));
    expect(converted.replace(/\s/g, "")).toBe(pem.replace(/\s/g, ""));
    await expect(importPKCS8(converted, "RS256")).resolves.toBeDefined();
  });
});

describe("hiding key values", () => {
  const keys = new Map([
    ["API", "sk-abc/123+xyz"],
    ["SHORT", "yes"],
    ["CERT", `-----BEGIN X-----\n${"Q".repeat(40)}\n-----END X-----`],
  ]);

  it("replaces a value in every form a program prints it", () => {
    for (const form of ["sk-abc/123+xyz", encodeURIComponent("sk-abc/123+xyz"), textToBase64("sk-abc/123+xyz")]) {
      expect(redact(`before ${form} after`, keys)).toContain("[API]");
      expect(keyIn(`before ${form} after`, keys)).toBe("API");
    }
    expect(redact(`line ${"Q".repeat(40)}`, keys)).toBe("line [CERT]");
  });

  it("hides the secrets of a whole .env file and leaves its settings readable", () => {
    const settings = {
      NODE_ENV: "development", APP_URL: "https://staging.example.com", AUTH_URL: "https://auth.example.com/v1", MAIL_FROM: "Hello@Example.com",
      REGION: "eu-west-1", DATABASE_URL: "postgres://app:app-password@localhost:5432/app",
    };
    const secrets = {
      LIVE_DATABASE_URL: "postgres://app:app-password@db.example.com/app", HOOK_URL: "https://hooks.example.com/services/T0000/abcdefghijklmnopqrstuvwx",
      SIGNED_URL: "https://files.example.com/a?signature=abc", ADMIN_PASSWORD: "correct-horse", SESSION: "9f8e7d6c5b4a39281706", LETTERS: "qpwoeirutyalskdjfhg",
    };
    const pasted = new Map(Object.entries({ ...settings, ...secrets }));
    for (const value of Object.values(settings)) expect(keyIn(`before ${value} after`, pasted), value).toBeNull();
    for (const [name, value] of Object.entries(secrets)) expect(redact(`before ${value} after`, pasted), name).toBe(`before [${name}] after`);
  });

  it("leaves ordinary text alone", () => {
    expect(redact("yes, -----BEGIN X-----", keys)).toBe("yes, -----BEGIN X-----");
    expect(keyIn("yes", keys)).toBeNull();
  });
});

describe("sites", () => {
  it("takes public host names and nothing wider", () => {
    expect(parseSite("https://API.example.com/v1?x=1")).toBe("api.example.com");
    expect(parseSite("*.example.com")).toBe("*.example.com");
    for (const bad of ["*", "*.com", "com", "localhost", "10.0.0.1", "169.254.169.254", "[::1]", "a.internal", "exa mple.com", "example.com:80", "*.*.com", ""]) expect(parseSite(bad), bad).toBeNull();
  });

  it("gives the plain computer, which has no project, nothing to fetch", () => {
    expect(networkRules(null, []).filter(rule => rule.domain === "github.com")).toEqual([{ domain: "github.com", action: "allow", methods: ["GET", "HEAD"] }]);
  });

  it("lets package managers read their registries, and nobody send anything there", () => {
    const rules = networkRules("octo/shop", []);
    for (const domain of ["index.crates.io", "repo.maven.apache.org", "services.gradle.org", "plugins-artifacts.gradle.org", "rubygems.org", "repo.packagist.org", "api.nuget.org"]) {
      expect(rules.filter(rule => rule.domain === domain)).toEqual([{ domain, action: "allow", methods: ["GET", "HEAD"] }]);
    }
    expect(rules.filter(rule => rule.domain === "storage.googleapis.com")).toEqual([{ domain: "storage.googleapis.com", action: "allow", methods: ["GET", "HEAD"], paths: ["/chrome-for-testing-public/*", "/proxy-golang-org-prod/*"] }]);
  });

  it("lets a computer read GitHub, fetch its own repository and push nowhere", () => {
    const rules = networkRules("octo/shop", ["api.example.com"]).filter(rule => rule.domain === "github.com");
    expect(rules).toEqual([
      { domain: "github.com", action: "allow", methods: ["GET", "HEAD"] },
      { domain: "github.com", action: "allow", methods: ["POST"], paths: ["/octo/shop/git-upload-pack", "/octo/shop.git/git-upload-pack"] },
    ]);
    expect(networkRules("octo/shop", ["api.example.com"])).toContainEqual({ domain: "api.example.com", action: "allow" });
    expect(networkRules("octo/shop", []).some(rule => rule.include === "source-hosting")).toBe(false);
    expect(networkRules("octo/shop", []).filter(rule => rule.domain === "api.github.com")).toEqual([{ domain: "api.github.com", action: "allow", methods: ["GET", "HEAD"], paths: ["/repos/*"] }]);
  });
});

describe("the setup", () => {
  it("accepts a complete one, and one with nothing but an install", () => {
    expect(parseSetup(SETUP)).toEqual({ setup: SETUP });
    expect(parseSetup({ install: "make deps\n" })).toEqual({ setup: { install: "make deps", start: "", terminals: [], notes: "" } });
  });

  it.each([
    ["not an object", []],
    ["an unknown field", { ...SETUP, secrets: ["x"] }],
    ["nothing to do", { notes: "x" }],
    ["a script that is not text", { ...SETUP, install: ["make deps"] }],
    ["a terminal without a command", { ...SETUP, terminals: [{ name: "web" }] }],
    ["a terminal whose name means something to a shell", { ...SETUP, terminals: [{ name: "$(x)", command: "x" }] }],
    ["a script without end", { ...SETUP, start: "x".repeat(70_000) }],
  ])("refuses %s", (_, setup) => expect(parseSetup(setup)).toHaveProperty("problem"));

  it("exports keys so that nothing in one runs", () => {
    expect(shellExports([["A", "$(touch x) it's"]])).toBe(`export A='$(touch x) it'\\''s'\n`);
  });
});

describe("the pull request gate", () => {
  const request = (over: Partial<PullRequest>): PullRequest => ({
    repo: "octo/shop", base: "main", baseSha: "", branch: "bridge/x", title: "Fix it", body: "Because", files: [file("src/a.ts")], media: [], requestedBy: "octocat", ...over,
  });
  const keys = new Map([["SHOP_KEY", "shop-secret-value"]]);
  const check = (over: Partial<PullRequest>) => () => checkPullRequest(request(over), keys);

  it("passes ordinary work", () => {
    expect(check({ files: [file("src/a.ts"), { path: "old.ts", mode: "000000", status: "D" }], media: [{ name: "after.png", bytes: PNG }] })).not.toThrow();
  });

  it.each([
    ["no change", { files: [] }, /no committed changes/],
    ["a workflow", { files: [file(".github/workflows/ci.yml")] }, /cannot be changed/],
    ["a workflow in another case", { files: [file(".GitHub/workflows/ci.yml")] }, /cannot be changed/],
    ["a path out of the repository", { files: [file("../x")] }, /cannot be published/],
    ["Git's own files", { files: [file("a/.git/config")] }, /cannot be published/],
    ["a link", { files: [file("a", "x", { mode: "120000", data: undefined })] }, /only plain files/],
    ["a submodule", { files: [file("a", "x", { mode: "160000", data: undefined })] }, /only plain files/],
    ["a key in a file", { files: [file("a.ts", "const k = 'shop-secret-value'")] }, /value of SHOP_KEY/],
    ["an encoded key in a file", { files: [file("a.ts", btoa("shop-secret-value"))] }, /value of SHOP_KEY/],
    ["a key in the description", { body: "uses shop-secret-value" }, /value of SHOP_KEY/],
    ["a two-line title", { title: "a\nb" }, /one line/],
    ["a picture that is not one", { media: [{ name: "a.png", bytes: new TextEncoder().encode("shop") }] }, /not the kind/],
    ["another kind of attachment", { media: [{ name: "a.svg", bytes: PNG }] }, /not the kind/],
  ])("refuses %s", (_, over, reason) => expect(check(over as Partial<PullRequest>)).toThrow(reason));

  it("shows a video as its preview and links the whole of it", () => {
    const text = mediaSection("octo/shop", "abc", [
      { name: "after-fix.mp4", hidden: true, bytes: PNG },
      { name: "after-fix.preview.gif", of: "after-fix.mp4", bytes: PNG },
    ]);
    expect(text).toContain("**after fix** ([full video](https://github.com/octo/shop/blob/abc/after-fix.mp4?raw=true))");
    expect(text).toContain("![after fix](https://github.com/octo/shop/blob/abc/after-fix.preview.gif?raw=true)");
    expect(mediaSection("octo/shop", "abc", [])).toBe("");
  });
});

const claim = (data: string) => `{"type":"bridge","events":[{"kind":"tool.completed","data":${data}}]}`;
describe("a line from a computer", () => {
  it("cannot say how far a setup is, however it is written", () => {
    for (const data of ['{"cloudSetup":{"state":"ready"}}', '{"\\u0063loudSetup":{"state":"ready"}}', '{"cloudSetupRun":{}}']) expect(fromComputer(claim(data))).toBe(claim("{}"));
    const plain = '{"type": "bridge", "events": [{"kind": "message.completed", "text": "cloudSetup", "id": 12345678901234567890}]}';
    expect(fromComputer(plain)).toBe(plain);
    expect(fromComputer('{"type":"bridge",')).toBeNull();
  });
});

describe("how far a setup is", () => {
  it("counts the time of each step, without the time it waits for the person", () => {
    let setup = begin("octo/shop", 0);
    setup = moved(setup, { step: "install", words: "Packages" }, 5_000);
    setup = moved(setup, { state: "waiting" }, 7_000);
    setup = moved(setup, { state: "working" }, 90_000);
    setup = moved(setup, { step: "test", words: "Starting" }, 91_000);
    setup = moved(setup, { step: "install", words: "Packages" }, 92_000);
    setup = moved(setup, { state: "ready" }, 96_000);
    expect(setup.steps).toEqual({ computer: { ms: 5_000, words: "Starting the computer" }, install: { ms: 7_000, words: "Packages" }, test: { ms: 1_000, words: "Starting" } });
  });

  it("stays as it is when nothing is new, and once it is over", () => {
    const setup = begin("octo/shop", 0);
    expect(moved(setup, { state: "working", signIn: null, words: "Starting the computer" }, 5_000)).toBe(setup);
    const over = moved(setup, { state: "stopped" }, 1_000);
    expect(moved(over, { state: "working", step: "install" }, 2_000)).toBe(over);
  });
});

describe("what the agent is told", () => {
  const all = [firstPrompt(null, false, ""), firstPrompt(SETUP, true, ""), carryOnPrompt, givenPrompt("key", ""), refusedPrompt("site", ""), failedBuildPrompt(1, ""), bridge.replaceAll("@openai/codex", "an agent's own package"), prepare].join("\n");

  it("is the same for every project: it names no repository, framework or outside service", () => {
    const named = /\b(?:next\.?js|react|vue|django|rails|laravel|express|supabase|firebase|clerk|auth0|stripe|openai|gemini|cloudflare|wrangler|vercel|netlify|aws|postgres|mysql|redis|mongo\w*|docker|chrome extension)\b/gi;
    expect([...all.matchAll(named)].map(([word]) => word)).toEqual([]);
  });

  it("offers every command the computer has", () => {
    for (const command of ["need-key", "need-site", "step", "save-setup", "pr"]) {
      expect(all).toContain(`bridge ${command}`);
      expect(bridge).toContain(`"${command}":`);
    }
  });
});
