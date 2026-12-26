import { reset, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { textToBase64 } from "../src/crypto";
import { BASE_SHA, chatId, machineOf, RECIPE, REPO, World } from "./world";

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
    for (const [action, body] of [["keys", { values: { A: "x" } }], ["retry", {}], ["claude", {}], ["sites", { sites: [] }]] as const) {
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

const says = (text: string) => ({ type: "assistant", message: { id: `m-${text}`, content: [{ type: "text", text }] } });

describe("setting a project up", () => {
  it("prepares a computer, then waits for the sign-in to Claude", async () => {
    const id = await world.start();
    expect(await world.project(id)).toMatchObject({ phase: "signin", claudeLink: expect.stringContaining("https://claude.ai/"), repo: "octo/shop", setUp: null });
    expect(world.github.find(call => call.path.includes("access_tokens"))?.body).toEqual({ repository_ids: [71], permissions: { contents: "read" } });
    expect(world.commands.join("\n")).not.toContain("ghs-");
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    expect(await world.settle(id)).toMatchObject({ phase: "ready", setUp: null });
    expect(world.prompts).toEqual([]);
  });

  it("asks again when the code is wrong", async () => {
    const id = await world.start();
    expect(await world.call("POST", `/v1/projects/${id}/claude`, { code: "wrong-code-123" })).toMatchObject({ status: 400, body: { error: "code_refused" } });
    expect((await world.project(id)).phase).toBe("signin");
  });

  it("happens in the first chat, which goes on to do what it was asked", async () => {
    await world.connect();
    const { status, body } = await world.say(1, "Fix the cart");
    expect(status).toBe(200);
    const { id } = body.project;
    expect(await world.settle(id)).toMatchObject({ phase: "signin" });
    expect((await world.chat(1)).project.claudeLink).toContain("https://claude.ai/");
    world.turns = [
      { lines: [says("Reading the project")], outbox: [need("1-a", "SHOP_KEY"), need("1-b", "MAIL_KEY"), { id: "1-c", kind: "site", name: "api.shop.example", why: "payments" }, { id: "1-d", kind: "question", why: "Which plan?" }] },
      { outbox: [{ id: "2-a", kind: "recipe", recipe: RECIPE }] },
      { lines: [says("Fixed"), { type: "result", subtype: "success", result: "Fixed" }] },
    ];
    world.steps = [[{ part: "install", code: 0 }], [{ part: "services", code: 0 }, { part: "tests", code: 0 }, { part: "proof", code: 0 }]];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    let project = await world.settle(id);
    expect(project.phase).toBe("waiting");
    expect(project.requests.map(request => request.kind)).toEqual(["key", "key", "site", "question"]);
    expect(machineOf(world, id).rules).not.toContainEqual({ domain: "api.shop.example", action: "allow" });
    expect(await world.chat(1)).toMatchObject({ active: true, working: true });

    const [, mail, site, question] = project.requests;
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    await world.call("POST", `/v1/projects/${id}/answer`, { request: mail?.id, text: null });
    await world.call("POST", `/v1/projects/${id}/answer`, { request: site?.id, text: "" });
    expect((await world.project(id)).phase).toBe("waiting");
    await world.call("POST", `/v1/projects/${id}/answer`, { request: question?.id, text: "The small one" });
    project = await world.settle(id);

    expect(project).toMatchObject({ phase: "ready", problem: null, setUp: { summary: "A small shop." }, sites: ["api.shop.example"] });
    expect(world.prompts[1]).toContain("SHOP_KEY is now in");
    expect(world.prompts[1]).toContain("MAIL_KEY: the person does not want");
    expect(world.prompts[1]).toContain("The small one");
    expect(world.prompts[2]).toMatch(/The person asks:\nFix the cart$/);
    expect(world.sessions).toEqual([null, "5e551011-1", null]);
    expect(machineOf(world, id).rules).toContainEqual({ domain: "api.shop.example", action: "allow" });
    expect(world.machines.has(`bridge-${id}-check`)).toBe(false);
    expect((await world.shown(1)).map(line => line.slice(0, 30))).toEqual([
      "I am getting a computer ready.",
      "This project is new here, so I",
      "Reading the project",
      "The setup works here. Now I fo",
      "$ install command", "> Done in 1 seconds",
      "$ services command", "> Done in 1 seconds",
      "$ tests command", "> Done in 1 seconds",
      "$ proof command", "> Done in 1 seconds",
      "The project works on an empty ",
      "Fixed",
      "= success: Fixed",
    ]);
    expect(await world.chat(1)).toMatchObject({ working: false });
  });

  it("gives the agent the output of the empty computer until the recipe works there", async () => {
    const id = await world.start();
    await world.say(1, "Hello");
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = [{ outbox: [{ id: "1-a", kind: "recipe", recipe: RECIPE }] }, { outbox: [{ id: "2-a", kind: "recipe", recipe: RECIPE }] }];
    world.steps = [[{ part: "install", code: 2, tail: "no such tool; key was shop-secret-value" }], [{ part: "install", code: 0 }], [{ part: "tests", code: 0 }]];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    expect((await world.settle(id)).setUp).not.toBeNull();
    expect(world.prompts[1]).toContain("no such tool; key was [SHOP_KEY]");
    expect(await world.shown(1)).toContain("> failed: Exit code 2\nno such tool; key was [SHOP_KEY]");
  });

  it("stops after several failed tries, and goes on with the next message", async () => {
    const id = await world.start();
    await world.say(1, "Hello");
    await world.say(2, "Me too");
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = Array.from({ length: 5 }, (_, at) => ({ outbox: [{ id: `${at}-a`, kind: "recipe", recipe: RECIPE }] }));
    world.steps = Array.from({ length: 4 }, () => [{ part: "install", code: 1 }]);
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    expect(await world.settle(id)).toMatchObject({ phase: "stopped", problem: expect.stringContaining("empty computer") });
    expect((await world.shown(1)).at(-1)).toMatch(/^= error: The setup worked for the agent/);
    expect((await world.shown(2)).at(-1)).toMatch(/^= error: The setup of this project stopped/);
    await world.say(1, "Use the other tool");
    expect(await world.settle(id)).toMatchObject({ phase: "ready", setUp: { summary: "A small shop." } });
    expect(world.prompts[4]).toContain("They wrote: Use the other tool");
    expect(world.prompts.slice(5).map(prompt => prompt.split("\n").at(-1))).toEqual(["Hello", "Me too"]);
  });

  it("refuses a recipe that holds a key's value or a key nobody was asked for", async () => {
    const id = await world.start();
    await world.say(1, "Hello");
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
    await world.say(1, "Hello");
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    const project = await world.settle(id);
    expect(world.prompts).toHaveLength(3);
    expect(project).toMatchObject({ phase: "stopped", problem: expect.stringContaining("without finishing") });
    world.turns = [{ outbox: [need("9-a", "SHOP_KEY")] }];
    await world.say(1, "Try the other script");
    expect((await world.settle(id)).phase).toBe("waiting");
    expect(world.prompts.at(-1)).toContain("They wrote: Try the other script");
  });

  it("asks for a new sign-in when Claude's ran out, and carries on where it was", async () => {
    const id = await world.start();
    await world.say(1, "Hello");
    world.turns = [{ lines: [{ type: "result", subtype: "success", result: "Please run /login", is_error: true }], exit: 1 }, { outbox: [need("1-a", "SHOP_KEY")] }];
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    world.signedIn = false;
    expect((await world.settle(id)).phase).toBe("signin");
    await world.call("POST", `/v1/projects/${id}/claude`, { code: "good-code-123" });
    expect((await world.settle(id)).phase).toBe("waiting");
    expect(world.sessions).toEqual([null, "5e551011-1"]);
  });

  it("rides out a computer provider that is briefly away, and says so when it stays away", async () => {
    await world.connect();
    const { body } = await world.call("POST", "/v1/projects", { repo: REPO.id });
    world.failing = 3;
    expect((await world.settle(body.id)).phase).toBe("signin");
    await world.call("DELETE", `/v1/projects/${body.id}`);
    world.failing = 100;
    const { body: chat } = await world.say(1, "Hello");
    expect(await world.settle(chat.project.id)).toMatchObject({ phase: "stopped", problem: expect.stringContaining("could not reach") });
    expect((await world.shown(1)).at(-1)).toContain("= error: Bridge could not reach");
    world.failing = 0;
    await world.say(1, "Again?");
    expect((await world.settle(chat.project.id)).phase).toBe("signin");
  });

  it("makes one project per repository, however it is asked for", async () => {
    await world.connect();
    const answers = await Promise.all([world.say(1, "One"), world.say(2, "Two"), world.call("POST", "/v1/projects", { repo: REPO.id })]);
    expect(new Set([answers[0].body.project.id, answers[1].body.project.id, answers[2].body.id]).size).toBe(1);
    expect((await world.call("GET", "/v1/home")).body.projects).toHaveLength(1);
  });

  it("says what is missing before a chat can start", async () => {
    expect(await world.say(1, "Hello")).toMatchObject({ status: 409, body: { error: "github_not_connected" } });
    await world.connect();
    expect(await world.say(1, "Hello", { repo: "octo/else" })).toMatchObject({ status: 409, body: { error: "repo_not_connected" } });
    expect((await world.call("GET", `/v1/chats/${chatId(1)}`)).status).toBe(404);
  });
});

describe("keys", () => {
  it("are encrypted at rest, never shown again, and never part of a command", async () => {
    const id = await world.ready();
    const { body } = await world.call("GET", `/v1/projects/${id}`);
    expect(JSON.stringify([body, await world.chat(1)])).not.toContain("shop-secret-value");
    expect(body.keys).toEqual([{ name: "SHOP_KEY", at: expect.any(Number) }]);
    expect(world.commands.join("\n")).not.toContain("shop-secret-value");
    await runInDurableObject(env.PROJECT.getByName(id), (_, state) => {
      const stored = JSON.stringify([state.storage.sql.exec("SELECT * FROM keys").toArray(), [...state.storage.kv.list()]]);
      expect(stored).not.toContain("shop-secret-value");
      expect(stored).not.toContain(btoa("shop-secret-value"));
    });
  });

  it("reach the project's own key file under the name it uses", async () => {
    const id = await world.ready();
    expect(machineOf(world, id).files).toEqual([{ path: "config/.env", text: "PORT=3000\nPAYMENT_KEY=shop-secret-value\n" }]);
  });

  it("are hidden in what the agent says and runs", async () => {
    const id = await world.ready();
    world.turns = [{ lines: [says("I see shop-secret-value"), { type: "assistant", message: { id: "x", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "echo shop-secret-value" } }] } }] }];
    await world.say(1, "Look");
    await world.settle(id);
    const shown = await world.shown(1);
    expect(shown).toContain("I see [SHOP_KEY]");
    expect(shown).toContain("$ echo [SHOP_KEY]");
  });

  it("refuses names and values that make no sense", async () => {
    const id = await world.start();
    for (const values of [{ "A B": "x" }, { A: " " }, {}, { A: "x".repeat(60_000) }]) expect((await world.call("POST", `/v1/projects/${id}/keys`, { values })).status).toBe(400);
  });
});

describe("a chat", () => {
  it("opens a pull request with pictures, as one commit on its own branch", async () => {
    const id = await world.ready();
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("5-a")] }];
    world.github.length = 0;
    await world.say(2, "Fix the cart, it's losing items!");
    expect((await world.settle(id)).phase).toBe("ready");
    expect(await world.chat(2)).toMatchObject({ working: false, pr: { number: 12, url: "https://github.com/octo/shop/pull/12" } });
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
    await world.say(2, "Fix the cart");
    await world.settle(id);
    expect(world.replies["5-a"]).toMatchObject({ ok: false, message: expect.stringContaining("value of SHOP_KEY") });
    expect(world.github.some(call => call.token?.includes("write"))).toBe(false);
    expect(await world.chat(2)).toMatchObject({ working: false, pr: null });
  });

  it("answers a question in one turn, without a pull request", async () => {
    const id = await world.ready();
    world.prompts.length = 0;
    world.turns = [{ lines: [says("It is a shop."), { type: "result", subtype: "success", result: "It is a shop." }] }];
    await world.say(2, "What is this?", { model: "claude-opus-5-6", effort: "high" });
    await world.settle(id);
    expect(world.prompts).toHaveLength(1);
    expect(world.models.at(-1)).toBe("claude-opus-5-6 high");
    expect(await world.shown(2)).toEqual(["It is a shop.", "= success: It is a shop."]);
  });

  it("goes on in its own branch, conversation and pull request after another chat had the computer", async () => {
    const id = await world.ready();
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("5-a")] }, {}, { outbox: [pr("6-a")] }];
    await world.say(2, "Fix the cart");
    await world.settle(id);
    const session = world.sessions.length;
    await world.say(3, "Something else");
    await world.settle(id);
    world.github.length = 0;
    await world.say(2, "Smaller, please");
    await world.settle(id);
    expect(world.sessions.at(-1)).toBe(`5e551011-${session}`);
    expect(world.prompts.at(-1)).toMatch(/^Smaller, please\n/);
    const [first, , second, , third] = machineOf(world, id).checkouts.slice(-5);
    expect(machineOf(world, id).checkouts.slice(-5)).toEqual([first, "(leave)", second, "(leave)", third]);
    expect(third).toBe(first);
    expect(world.replies["6-a"]).toMatchObject({ ok: true, message: expect.stringContaining("Updated") });
    expect(world.github.some(call => call.method === "PATCH" && call.path === "/repos/octo/shop/pulls/12")).toBe(true);
    expect(world.github.some(call => call.method === "PATCH" && call.path.includes("/refs/heads/bridge/") && call.body?.force === false)).toBe(true);
  });

  it("waits while another chat has the computer, and starts by itself", async () => {
    const id = await world.ready();
    world.turns = [{ lines: [says("First")] }, { lines: [says("Second")] }];
    await world.say(2, "One");
    await world.say(3, "Two");
    expect(await world.chat(3)).toMatchObject({ active: false, working: true, project: { requests: [] } });
    await world.settle(id);
    expect((await world.shown(2))[0]).toBe("First");
    expect(await world.shown(3)).toEqual([expect.stringContaining("Another chat"), "Second", "= success: Done"]);
  });

  it("can be stopped, hears no more of what it asked for, and goes on with the next message", async () => {
    const id = await world.ready();
    world.turns = [{ outbox: [need("7-a", "OTHER_KEY")] }];
    await world.say(2, "One");
    expect((await world.settle(id)).phase).toBe("waiting");
    await world.say(3, "Two");
    await world.call("POST", `/v1/chats/${chatId(2)}/stop`);
    expect((await world.shown(2)).at(-1)).toBe("= interrupted: ");
    expect(await world.settle(id)).toMatchObject({ phase: "ready", requests: [] });
    expect((await world.shown(3)).at(-1)).toBe("= success: Done");
    const { body } = await world.say(2, "Without that key");
    await world.settle(id);
    expect((await world.chat(2, body.from)).lines.map(({ line }) => JSON.parse(line).type)).toEqual(["result"]);
    expect((await world.shown(2)).at(-1)).toBe("= success: Done");
  });

  it("takes a message once, however often it is sent", async () => {
    const id = await world.ready();
    world.prompts.length = 0;
    const message = crypto.randomUUID();
    await world.say(2, "Once", { message });
    await world.settle(id);
    await world.say(2, "Once", { message });
    await world.settle(id);
    expect(world.prompts).toHaveLength(1);
  });

  it("belongs to one person", async () => {
    await world.ready();
    await world.connect("user_other");
    expect((await world.call("GET", `/v1/chats/${chatId(1)}`, undefined, "user_other")).status).toBe(404);
    expect((await world.call("POST", `/v1/chats/${chatId(1)}/stop`, {}, "user_other")).status).toBe(404);
  });

  it("gets a newer program on its computer while the agent works", async () => {
    const id = await world.ready();
    await world.say(2, "One");
    await runInDurableObject(env.PROJECT.getByName(id), (_, state) => state.storage.kv.put("program", 1));
    const before = world.commands.filter(command => command.includes("/usr/local/bin/bridge")).length;
    await world.settle(id);
    expect(world.commands.filter(command => command.includes("/usr/local/bin/bridge"))).toHaveLength(before + 1);
  });
});

it("removing a project deletes its computers and everything stored", async () => {
  const id = await world.ready();
  expect((await world.call("DELETE", `/v1/projects/${id}`)).body).toEqual({ removed: true });
  expect(world.machines.size).toBe(0);
  expect((await world.call("GET", "/v1/home")).body.projects).toEqual([]);
  expect((await world.call("GET", `/v1/projects/${id}`)).status).toBe(404);
  expect((await world.call("GET", `/v1/chats/${chatId(1)}`)).status).toBe(404);
});
