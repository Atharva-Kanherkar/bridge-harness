import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { textToBase64 } from "../src/crypto";
import { BASE_SHA, machineOf, RECIPE, REPO, World } from "./world";

let world: World;
beforeEach(async () => {
  await reset();
  world = await new World().install();
});

const work = (path: string, text = "fixed") => ({ files: [{ path, mode: "100644", status: "M", data: textToBase64(text) }] });
const pr = (id: string) => ({ id, kind: "pr", title: "Fix the cart", body: "It lost items.", media: [{ path: "/tmp/after.png", name: "after.png" }] });
const need = (id: string, name: string) => ({ id, kind: "key", name, why: `for ${name}` });

describe("who gets in", () => {
  it("refuses strangers, people not on the list, and other apps' tokens", async () => {
    expect((await world.browse("https://projects.test/v1/home")).status).toBe(401);
    expect(await world.call("GET", "/v1/home", undefined, "user_stranger")).toMatchObject({ status: 403, body: { error: "not_open_yet" } });
    const foreign = await world.browse("https://projects.test/v1/home", { headers: { authorization: `Bearer ${await world.token("user_owner", "client_else")}` } });
    expect(foreign.status).toBe(401);
  });

  it("hides a project from everybody but the person who made it", async () => {
    const id = await world.start();
    expect(await world.call("GET", `/v1/projects/${id}`, undefined, "user_other")).toMatchObject({ status: 404 });
    for (const [action, body] of [["keys", { values: { A: "x" } }], ["tasks", { text: "x" }], ["claude", {}], ["stop", {}], ["sites", { sites: [] }]] as const) {
      expect((await world.call("POST", `/v1/projects/${id}/${action}`, body, "user_other")).status, action).toBe(404);
    }
    expect((await world.call("DELETE", `/v1/projects/${id}`, undefined, "user_other")).status).toBe(404);
    expect((await world.call("GET", "/v1/home", undefined, "user_other")).body.projects).toEqual([]);
  });
});

describe("connecting GitHub", () => {
  it("creates the bot once, then connects after the code is confirmed", async () => {
    await world.connect();
    expect((await world.call("GET", "/v1/home")).body.github).toEqual({ login: "octocat", repos: [{ id: 71, name: "octo/shop", private: true }] });
    await world.connect("user_other");
    expect(world.github.filter(call => call.path.endsWith("/conversions"))).toHaveLength(1);
    expect(world.github.some(call => call.method === "DELETE" && call.path === "/applications/Iv1.test/token")).toBe(true);
  });

  it("connects nothing until the person confirms the code", async () => {
    await world.connect("user_owner");
    const { body } = await world.call("POST", "/v1/github/connect", {}, "user_other");
    const state = new URL(body.url).searchParams.get("state");
    const page = await world.browse(`https://projects.test/github/callback?code=oauth-code&state=${state}`);
    expect(await page.text()).toContain(body.code);
    expect((await world.call("GET", "/v1/home", undefined, "user_other")).body.github).toBeNull();
  });

  it("only lets an operator create the bot", async () => {
    expect(await world.call("POST", "/v1/github/connect", {}, "user_other")).toMatchObject({ status: 503, body: { error: "github_not_set_up" } });
  });

  it("refuses a link that was not made here", async () => {
    await world.connect();
    const page = await world.browse("https://projects.test/github/callback?code=oauth-code&state=forged.state");
    expect(page.status).toBe(400);
  });

  it("offers only repositories the person can push to", async () => {
    world.repos = [REPO, { ...REPO, id: 72, full_name: "octo/read-only", permissions: { push: false } }, { ...REPO, id: 73, full_name: "octo/old", archived: true }];
    await world.connect();
    expect((await world.call("GET", "/v1/home")).body.github?.repos).toHaveLength(1);
    expect((await world.call("POST", "/v1/projects", { repo: 72 })).status).toBe(404);
  });
});

describe("setting a project up", () => {
  it("prepares a computer, then waits for the sign-in to Claude", async () => {
    const id = await world.start();
    expect((await world.project(id)).project).toMatchObject({ phase: "signin", claudeLink: expect.stringContaining("https://claude.ai/"), repo: "octo/shop" });
    expect(world.github.find(call => call.path.includes("access_tokens"))?.body).toEqual({ repository_ids: [71], permissions: { contents: "read" } });
    expect(world.commands.join("\n")).not.toContain("ghs-");
  });

  it("asks again when the code is wrong", async () => {
    const id = await world.start();
    expect(await world.call("POST", `/v1/projects/${id}/claude`, { code: "wrong-code-123" })).toMatchObject({ status: 400, body: { error: "code_refused" } });
    expect((await world.project(id)).project.phase).toBe("signin");
  });

  it("collects what the agent needs, wakes it once everything is answered, and proves the recipe elsewhere", async () => {
    const id = await world.start();
    world.turns = [
      { events: [{ kind: "text", text: "Reading the project" }], outbox: [need("1-a", "SHOP_KEY"), need("1-b", "MAIL_KEY"), { id: "1-c", kind: "site", name: "api.shop.example", why: "payments" }, { id: "1-d", kind: "question", why: "Which plan?" }] },
      { outbox: [{ id: "2-a", kind: "recipe", recipe: RECIPE }] },
    ];
    world.steps = [[{ part: "install", code: 0 }], [{ part: "services", code: 0 }, { part: "tests", code: 0 }, { part: "proof", code: 0 }]];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    let { project } = await world.settle(id);
    expect(project.phase).toBe("waiting");
    expect(project.requests.map((request) => request.kind)).toEqual(["key", "key", "site", "question"]);
    expect(machineOf(world, id).rules).not.toContainEqual({ domain: "api.shop.example", action: "allow" });

    const [, mail, site, question] = project.requests;
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    await world.call("POST", `/v1/projects/${id}/answer`, { request: mail?.id, text: null });
    await world.call("POST", `/v1/projects/${id}/answer`, { request: site?.id, text: "" });
    expect((await world.project(id)).project.phase).toBe("waiting");
    await world.call("POST", `/v1/projects/${id}/answer`, { request: question?.id, text: "The small one" });
    ({ project } = await world.settle(id));

    expect(project).toMatchObject({ phase: "ready", problem: null, setUp: { summary: "A small shop.", tests: 1, proof: 1 }, sites: ["api.shop.example"] });
    expect(project.steps.map((step) => [step.part, step.code])).toEqual([["install", 0], ["services", 0], ["tests", 0], ["proof", 0]]);
    expect(world.prompts[1]).toContain("SHOP_KEY is now in");
    expect(world.prompts[1]).toContain("MAIL_KEY: the person does not want");
    expect(world.prompts[1]).toContain("The small one");
    expect(world.sessions).toEqual([null, "5e551011-aaaa"]);
    expect(machineOf(world, id).rules).toContainEqual({ domain: "api.shop.example", action: "allow" });
    expect(world.machines.has(`bridge-${id}-check`)).toBe(false);
  });

  it("gives the agent the output of the empty computer until the recipe works there", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = [{ outbox: [{ id: "1-a", kind: "recipe", recipe: RECIPE }] }, { outbox: [{ id: "2-a", kind: "recipe", recipe: RECIPE }] }];
    world.steps = [[{ part: "install", code: 2, tail: "no such tool; key was shop-secret-value" }], [{ part: "install", code: 0 }], [{ part: "tests", code: 0 }]];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    const { project } = await world.settle(id);
    expect(project.phase).toBe("ready");
    expect(world.prompts[1]).toContain("no such tool; key was [SHOP_KEY]");
  });

  it("stops after several failed tries and can be tried again", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = Array.from({ length: 5 }, (_, at) => ({ outbox: [{ id: `${at}-a`, kind: "recipe", recipe: RECIPE }] }));
    world.steps = Array.from({ length: 4 }, () => [{ part: "install", code: 1 }]);
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    const { project } = await world.settle(id);
    expect(project).toMatchObject({ phase: "stopped", problem: expect.stringContaining("empty computer") });
    await world.call("POST", `/v1/projects/${id}/retry`);
    expect((await world.settle(id)).project.phase).toBe("ready");
  });

  it("refuses a recipe that holds a key's value or a key nobody was asked for", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = [{ outbox: [
      { id: "1-a", kind: "recipe", recipe: { ...RECIPE, tests: ["KEY=shop-secret-value make test"] } },
      { id: "1-b", kind: "recipe", recipe: { ...RECIPE, keys: [...RECIPE.keys, { name: "OTHER", why: "x" }] } },
    ] }];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    await world.settle(id);
    expect(world.replies["1-a"]).toMatchObject({ ok: false, message: expect.stringContaining("value of SHOP_KEY") });
    expect(world.replies["1-b"]).toMatchObject({ ok: false, message: expect.stringContaining("nobody was asked for OTHER") });
  });

  it("reminds an agent that ended early, then stops with its reason to the person", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    const { project } = await world.settle(id);
    expect(world.prompts).toHaveLength(3);
    expect(project).toMatchObject({ phase: "stopped", problem: expect.stringContaining("without finishing") });
    world.turns = [{ outbox: [need("9-a", "SHOP_KEY")] }];
    await world.call("POST", `/v1/projects/${id}/tell`, { text: "Try the other script" });
    expect((await world.settle(id)).project.phase).toBe("waiting");
    expect(world.prompts.at(-1)).toContain("They wrote: Try the other script");
  });

  it("asks for a new sign-in when Claude's ran out, and carries on where it was", async () => {
    const id = await world.start();
    world.turns = [{ events: [{ kind: "result", text: "Please run /login", error: true }], exit: 1 }, { outbox: [need("1-a", "SHOP_KEY")] }];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    world.signedIn = false;
    expect((await world.settle(id)).project.phase).toBe("signin");
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    expect((await world.settle(id)).project.phase).toBe("waiting");
    expect(world.sessions).toEqual([null, "5e551011-aaaa"]);
  });

  it("rides out a computer provider that is briefly away, and says so when it stays away", async () => {
    await world.connect();
    const { body } = await world.call("POST", "/v1/projects", { repo: REPO.id });
    world.failing = 3;
    expect((await world.settle(body.id)).project.phase).toBe("signin");
    const second = await world.call("POST", "/v1/projects", { repo: REPO.id });
    world.failing = 100;
    expect((await world.settle(second.body.id)).project).toMatchObject({ phase: "stopped", problem: expect.stringContaining("could not reach") });
  });
});

describe("keys", () => {
  it("are encrypted at rest, never shown again, and never part of a command", async () => {
    const id = await world.ready();
    const { body } = await world.call("GET", `/v1/projects/${id}?after=0`);
    expect(JSON.stringify(body)).not.toContain("shop-secret-value");
    expect(body.project.keys).toEqual([{ name: "SHOP_KEY", at: expect.any(Number) }]);
    expect(world.commands.join("\n")).not.toContain("shop-secret-value");
    await runInDurableObject(env.PROJECT.getByName(id), (_, state) => {
      const stored = JSON.stringify([state.storage.sql.exec("SELECT * FROM keys").toArray(), [...state.storage.kv.list()]]);
      expect(stored).not.toContain("shop-secret-value");
      expect(stored).not.toContain(btoa("shop-secret-value"));
    });
  });

  it("reach the project's own key file under the name it uses", async () => {
    const id = await world.ready();
    world.turns = [{ exit: 0 }];
    await world.call("POST", `/v1/projects/${id}/tasks`, { text: "Look" });
    await world.settle(id);
    expect(machineOf(world, id).files).toEqual([{ path: "config/.env", text: "PORT=3000\nPAYMENT_KEY=shop-secret-value\n" }]);
  });

  it("are hidden in what the agent says", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = [{ events: [{ kind: "text", text: "I see shop-secret-value" }, { kind: "tool", text: "Bash: echo shop-secret-value" }] }];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    const { events } = await world.settle(id);
    const said = events.map((event) => event.text);
    expect(said).toContain("I see [SHOP_KEY]");
    expect(said).toContain("Bash: echo [SHOP_KEY]");
  });

  it("refuses names and values that make no sense", async () => {
    const id = await world.start();
    for (const values of [{ "A B": "x" }, { A: " " }, {}, { A: "x".repeat(60_000) }]) expect((await world.call("POST", `/v1/projects/${id}/keys`, { values })).status).toBe(400);
  });
});

describe("a task", () => {
  it("opens a pull request with pictures, as one commit on its own branch", async () => {
    const id = await world.ready();
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("5-a")] }];
    world.github.length = 0;
    await world.call("POST", `/v1/projects/${id}/tasks`, { text: "Fix the cart, it's losing items!" });
    const { project } = await world.settle(id);
    expect(project).toMatchObject({ phase: "ready", runs: [{ state: "done", pr: { number: 12, url: "https://github.com/octo/shop/pull/12" } }] });
    const branch = machineOf(world, id).checkouts.at(-1) ?? "";
    expect(branch).toMatch(/^bridge\/fix-the-cart-it-s-losing-[0-9a-f]{8}$/);
    const opened = world.github.find(call => call.method === "POST" && call.path === "/repos/octo/shop/pulls");
    expect(opened?.body).toMatchObject({ head: branch, base: "main", title: "Fix the cart" });
    expect(opened?.body?.body).toMatch(/^It lost items\.\n\n## Screenshots and recordings[\s\S]+after\.png\?raw=true\)\n\nRequested by @octocat$/);
    const refs = world.github.filter(call => call.path.endsWith("/git/refs")).map(call => call.body?.ref);
    expect(refs).toEqual([`refs/heads/${branch}`, `refs/heads/${branch.replace("bridge/", "bridge-media/")}`]);
    expect(world.github.find(call => call.method === "POST" && call.path.endsWith("/git/commits"))?.body?.parents).toEqual([BASE_SHA]);
    expect(world.github.filter(call => call.path.includes("access_tokens")).map(call => call.body?.permissions)).toEqual([{ contents: "read" }, { contents: "write", pull_requests: "write" }]);
    expect(world.commands.join("\n")).not.toContain("ghs-");
  });

  it("publishes nothing that breaks a rule, and tells the agent why", async () => {
    const id = await world.ready();
    world.changes = work("src/cart.ts", "key = shop-secret-value");
    world.turns = [{ outbox: [pr("5-a")] }];
    world.github.length = 0;
    await world.call("POST", `/v1/projects/${id}/tasks`, { text: "Fix the cart" });
    const { project } = await world.settle(id);
    expect(world.replies["5-a"]).toMatchObject({ ok: false, message: expect.stringContaining("value of SHOP_KEY") });
    expect(world.github.some(call => call.token?.includes("write"))).toBe(false);
    expect(project.runs[0]).toMatchObject({ state: "done", pr: null });
  });

  it("updates the same pull request when the person writes again", async () => {
    const id = await world.ready();
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("5-a")] }, { outbox: [pr("6-a")] }];
    await world.call("POST", `/v1/projects/${id}/tasks`, { text: "Fix the cart" });
    await world.settle(id);
    world.github.length = 0;
    await world.call("POST", `/v1/projects/${id}/tell`, { text: "Smaller, please" });
    const { project } = await world.settle(id);
    expect(project.runs).toHaveLength(1);
    expect(world.replies["6-a"]).toMatchObject({ ok: true, message: expect.stringContaining("Updated") });
    expect(world.github.some(call => call.method === "PATCH" && call.path === "/repos/octo/shop/pulls/12")).toBe(true);
    expect(world.github.some(call => call.method === "PATCH" && call.path.includes("/refs/heads/bridge/") && call.body?.force === false)).toBe(true);
  });

  it("runs one at a time, only on a project that is set up, and can be stopped", async () => {
    const waiting = await world.start();
    expect(await world.call("POST", `/v1/projects/${waiting}/tasks`, { text: "x" })).toMatchObject({ status: 409, body: { error: "not_ready" } });
    const id = await world.ready();
    await world.call("POST", `/v1/projects/${id}/tasks`, { text: "One" });
    expect(await world.call("POST", `/v1/projects/${id}/tasks`, { text: "Two" })).toMatchObject({ status: 409, body: { error: "busy" } });
    await world.call("POST", `/v1/projects/${id}/stop`);
    expect((await world.settle(id)).project).toMatchObject({ phase: "stopped", problem: "Stopped.", runs: [{ state: "stopped" }] });
  });
});

it("removing a project deletes its computers and everything stored", async () => {
  const id = await world.ready();
  expect((await world.call("DELETE", `/v1/projects/${id}`)).body).toEqual({ removed: true });
  expect(world.machines.size).toBe(0);
  expect((await world.call("GET", "/v1/home")).body.projects).toEqual([]);
  expect((await world.call("GET", `/v1/projects/${id}`)).status).toBe(404);
});
