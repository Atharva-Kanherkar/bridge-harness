import { reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { textToBase64 } from "../src/crypto";
import { BASE_SHA, chatId, CLAUDE, PACK, REPO, SETUP, World } from "./world";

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
    for (const [action, body] of [["keys", { values: { A: "x" } }], ["setup", { setup: SETUP }], ["build", {}], ["sites", { sites: [] }]] as const) {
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

const later = (id: number, name: string, more = {}) => ({ ...REPO, id, full_name: name, ...more });

describe("a repository made after GitHub was connected", () => {
  it("can be used in a chat at once, by a person who can push to it", async () => {
    await world.connect();
    world.repos = [REPO, later(74, "octo/new"), later(75, "octo/read-only", { permissions: { push: false } }), later(76, "octo/old", { archived: true })];
    expect((await world.say(1, "Hello", { repo: "Octo/new" })).status).toBe(200);
    expect((await world.call("GET", "/v1/home")).body).toMatchObject({ projects: [{ repo: "octo/new" }], github: { repos: [{ name: "octo/new" }, { name: "octo/shop" }] } });
    for (const [at, repo] of ["octo/read-only", "octo/old", "octo/unknown", "octo/..", "octo/shop/../new"].entries()) {
      expect(await world.say(at + 2, "Hello", { repo }), repo).toMatchObject({ status: 409, body: { error: "repo_not_connected" } });
    }
  });

  it("shows in the settings by itself when it is the person's own", async () => {
    world.repos = [later(71, "octocat/shop")];
    await world.connect();
    world.repos = [later(71, "octocat/shop"), later(74, "octocat/new"), later(75, "octo/somebody-elses")];
    await world.call("GET", "/v1/home");
    await expect.poll(async () => (await world.call("GET", "/v1/home")).body.github?.repos.map(repo => repo.name)).toEqual(["octocat/new", "octocat/shop"]);
    expect(world.github.filter(call => call.path.startsWith("/installation/repositories"))).toHaveLength(1);
  });
});

const event = (kind: string, more: Record<string, unknown>) => ({ type: "bridge", events: [{ kind, ...more }] });
const says = (text: string) => event("assistant.message", { itemId: `m-${text}`, role: "assistant", text });
const step = (id: string, name: string, words: string) => ({ id, kind: "step", step: name, words });
const save = (id: string, setup: unknown = SETUP) => ({ id, kind: "setup", setup });

const codex = (refresh: string) => JSON.stringify({ tokens: { refresh_token: refresh, access_token: `${refresh}-access` } });

describe("signing agents in", () => {
  it("happens once for every chat and project, for the agent the chat uses", async () => {
    await world.start("Fix the cart");
    expect(await world.chat(1)).toMatchObject({ phase: "signin", working: true, signIn: "claude" });
    expect((await world.call("GET", "/v1/home")).body.agents).toEqual({});
    await world.say(2, "Me too", { harness: "codex", model: "gpt-6-luna" });
    expect(await world.settle(2)).toMatchObject({ phase: "signin", signIn: "codex" });
    expect((await world.signIn()).status).toBe(200);
    expect(await world.settle(1)).toMatchObject({ phase: "ready", signIn: null });
    expect((await world.settle(2)).phase).toBe("signin");
    expect((await world.signIn("codex", "plan", { auth: codex("codex-not-a-real-token") })).status).toBe(200);
    expect((await world.settle(2)).phase).toBe("ready");
    expect((await world.call("GET", "/v1/home")).body.agents).toEqual({ claude: { way: "plan", at: expect.any(Number) }, codex: { way: "plan", at: expect.any(Number) } });
    expect(world.asks).toMatchObject([{ harness: "claude", model: null, fresh: true }, { harness: "codex", model: "gpt-6-luna", fresh: true }]);
    expect(world.machine("bridge-chat-").agents).toMatchObject({ env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE }, files: { "codex-auth.json": codex("codex-not-a-real-token") } });
    expect(world.commands.join("\n")).not.toMatch(new RegExp(`${CLAUDE}|codex-not-a-real`));
  });

  it("opens a computer to what the person's agents talk to, and a build to none of it", async () => {
    const id = await world.ready();
    await world.signIn("claude", "bedrock", { region: "eu-west-1", key: "bedrock-not-a-real-key", model: "eu.anthropic.claude" });
    await world.say(2, "Hello", { model: "claude-opus-5-6", effort: "high" });
    await world.settle(2);
    const sites = (start: string) => world.machine(start).rules.map(rule => rule.domain);
    expect(sites("bridge-chat-")).toContain("bedrock-runtime.eu-west-1.amazonaws.com");
    expect(sites("bridge-chat-")).not.toContain("api.anthropic.com");
    expect(sites(`bridge-${id}-b`).filter(site => /anthropic|claude|bedrock/.test(site ?? ""))).toEqual([]);
    expect(world.machine("bridge-chat-").agents?.env).toEqual({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1", AWS_BEARER_TOKEN_BEDROCK: "bedrock-not-a-real-key", ANTHROPIC_MODEL: "eu.anthropic.claude" });
    expect(world.asks.at(-1)).toMatchObject({ model: null, effort: null });
  });

  it("refuses what cannot be a sign-in, and says which field is wrong", async () => {
    const wrong: [string, string, Record<string, unknown>, string][] = [
      ["claude", "plan", { token: "nonsense" }, "way"],
      ["claude", "oauth", { key: "not-a-real-key" }, "way"],
      ["claude", "constructor", {}, "way"],
      ["claude", "key", { key: "two words" }, "key"],
      ["claude", "bedrock", { region: "eu-west-1.evil.example/", key: "not-a-real-key" }, "region"],
      ["claude", "vertex", { project: "my-company", region: "global", account: "{}" }, "account"],
      ["claude", "gateway", { url: "http://ai.example.com", key: "not-a-real-key" }, "url"],
      ["claude", "gateway", { url: "https://127.0.0.1", key: "not-a-real-key" }, "url"],
      ["codex", "plan", { auth: '{"tokens":{}}' }, "way"],
      ["codex", "azure", { resource: "my-company", key: "not-a-real-key" }, "model"],
      ["opencode", "plan", {}, "way"],
    ];
    for (const [agent, way, values, detail] of wrong) {
      expect(await world.signIn(agent, way, values), `${agent} ${way}`).toMatchObject({ status: 400, body: { error: "sign_in_refused", detail } });
    }
    expect((await world.signIn("cursor", "key", { key: "not-a-real-key" })).status).toBe(404);
    expect((await world.call("GET", "/v1/home")).body.agents).toEqual({});
  });

  it("is asked for again when the agent is refused, and the message is not lost", async () => {
    await world.start("Fix the cart");
    world.turns = [{ stderr: "Failed to authenticate. API Error: 401 OAuth access token is invalid.", exit: 1 }];
    await world.signIn();
    expect(await world.settle(1)).toMatchObject({ phase: "signin", signIn: "claude" });
    await world.signIn();
    expect((await world.settle(1)).phase).toBe("ready");
    expect(world.prompts).toHaveLength(2);
    expect(world.prompts[1]).toBe(world.prompts[0]);
    expect(world.asks.map(ask => ask.fresh)).toEqual([true, true]);
    expect((await world.shown(1)).slice(1)).toEqual(["= completed"]);
  });

  it("follows Codex when it renews its sign-in, but not from a computer that had an older one", async () => {
    await world.connect();
    await world.signIn("codex", "plan", { auth: codex("first") });
    world.turns = [{ codex: codex("second") }];
    await world.say(1, "Hello", { harness: "codex" });
    await world.settle(1);
    await world.say(2, "Hello", { harness: "codex" });
    await world.settle(2);
    expect(world.machine("bridge-chat-").agents?.files["codex-auth.json"]).toBe(codex("second"));
    const old = world.machine("bridge-chat-").agents?.codexAt ?? 0;
    await world.signIn("codex", "plan", { auth: codex("third") });
    await runInDurableObject(env.ACCOUNT.getByName("user_owner"), mine => mine.renewCodex(codex("fourth"), old));
    expect((await runInDurableObject(env.ACCOUNT.getByName("user_owner"), mine => mine.signed())).agents.files["codex-auth.json"]).toBe(codex("third"));
  });

  it("can be forgotten", async () => {
    await world.ready();
    await world.call("POST", "/v1/agents/claude/forget");
    await world.say(1, "More");
    expect((await world.settle(1)).phase).toBe("signin");
  });
});

describe("what the chat takes along", () => {
  it("is on its own computer while the agent works, and on no other", async () => {
    const id = await world.ready();
    expect(world.machine("bridge-chat-").pack).toEqual(PACK);
    expect(world.machine(`bridge-${id}-b`)).toMatchObject({ agents: null, pack: null });
    expect(await runInDurableObject(world.chatObject(1), stored)).not.toContain("Prices are in cents");
  });

  it("comes back as something to remember, without the project's secrets", async () => {
    await world.ready();
    world.turns = [{ lines: [{ type: "bridge_memory", body: "The key is shop-secret-value", kind: "fact", rationale: "" }, { type: "system", subtype: "init" }] }];
    await world.say(2, "Hello");
    const { lines } = await world.settle(2);
    expect(lines.map(({ line }) => JSON.parse(line))).toEqual([{ type: "bridge_memory", body: "The key is [SHOP_KEY]", kind: "fact", rationale: "" }, event("turn.completed", { status: "completed" })]);
  });
});

describe("setting a project up", () => {
  it("is a chat: the agent asks, saves the setup, and new chats start on its build", async () => {
    const id = await world.start("Set up your environment for this repo.");
    world.turns = [
      { lines: [says("Reading the project")], outbox: [need("1-a", "SHOP_KEY"), need("1-b", "MAIL_KEY"), { id: "1-c", kind: "site", name: "api.shop.example", why: "payments" }] },
      { lines: [says("Installed")], outbox: [save("2-a")] },
    ];
    await world.signIn();
    const chat = await world.settle(1);
    expect(chat).toMatchObject({ phase: "waiting", working: true });
    expect(chat.requests.map(({ kind, name }) => [kind, name])).toEqual([["key", "SHOP_KEY"], ["key", "MAIL_KEY"], ["site", "api.shop.example"]]);
    expect(world.machine("bridge-chat-").from).toMatch(/^bridge-plain-/);
    const [, mail, site] = chat.requests;
    await world.act(1, "keys", { values: { SHOP_KEY: "shop-secret-value" } });
    await world.act(1, "answer", { request: mail?.id, allow: false });
    expect((await world.chat(1)).phase).toBe("waiting");
    await world.act(1, "answer", { request: site?.id, allow: true });
    expect(await world.settle(1)).toMatchObject({ phase: "ready", working: false, requests: [] });

    expect(world.prompts[0]).toMatch(/Nobody has set up[\s\S]+The person writes:\nSet up your environment for this repo\.$/);
    expect(world.prompts[1]).toContain("(SHOP_KEY is set now");
    expect(world.prompts[1]).toContain("does not want to give MAIL_KEY");
    expect(world.prompts[1]).toContain("(api.shop.example is open now.)");
    expect(world.asks.map(ask => ask.fresh)).toEqual([true, false]);
    expect(world.machine("bridge-chat-").rules).toContainEqual({ domain: "api.shop.example", action: "allow" });
    expect(await world.project(id)).toMatchObject({ setup: SETUP, build: { state: "ready" }, sites: ["api.shop.example"] });
    expect((await world.shown(1)).slice(1)).toEqual(["Reading the project", "Installed", "$ bridge build", "> Done in 40 seconds", "= completed"]);

    const build = world.machine(`bridge-${id}-b`);
    expect(build).toMatchObject({ from: expect.stringMatching(/^bridge-plain-/), setup: SETUP, agents: null, shell: expect.stringContaining("SHOP_KEY") });
    await world.say(2, "Fix the cart");
    await world.settle(2);
    expect(world.machine("bridge-chat-")).toMatchObject({ from: build.name, setup: SETUP, agents: { env: { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE } } });
    expect(world.prompts.at(-1)).toMatch(/prepared with the project's saved setup[\s\S]+make deps[\s\S]+Fix the cart$/);
  });

  it("shows how far it is, step by step, and tells the project", async () => {
    const id = await world.start("Set up your environment for this repo.");
    world.turns = [
      { outbox: [need("1-a", "SHOP_KEY"), { ...need("1-b", "MAP_KEY"), optional: true }, step("1-c", "install", "System packages")] },
      { outbox: [step("2-a", "install", "Project packages"), step("2-b", "test", "Starting the app"), save("2-c")] },
    ];
    expect((await world.progress(1)).at(-1)).toMatchObject({ repo: "octo/shop", state: "waiting", now: "computer", signIn: "claude", specs: { system: "Ubuntu 26.04", cpus: 8, memoryGb: 16, diskGb: 99 } });
    await world.signIn();
    expect(await world.settle(1)).toMatchObject({ phase: "waiting", steps: true });
    expect((await world.call("GET", "/v1/home")).body.projects).toMatchObject([{ setUp: false, step: 4 }]);
    await world.act(1, "keys", { values: { SHOP_KEY: "shop-secret-value" } });
    await world.settle(1);

    const all = await world.progress(1);
    const moves = all.map(({ now, state, steps }) => `${now} ${state}: ${steps[now]?.words}`);
    expect(moves.filter((move, at) => move !== moves[at - 1])).toEqual([
      "computer working: Starting the computer",
      "computer working: Getting your code",
      "computer working: Starting the agent",
      "computer waiting: Starting the agent",
      "computer working: Starting the agent",
      "read working: How it installs and runs",
      "install working: System packages",
      "install waiting: System packages",
      "install working: System packages",
      "install working: Project packages",
      "test working: Starting the app",
      "clean working: The install, from scratch",
      "clean ready: New chats start on it",
    ]);
    expect(all.at(-1)).toMatchObject({ signIn: null, script: SETUP.install, needs: [{ name: "SHOP_KEY", state: "given" }, { name: "MAP_KEY", optional: true, state: "open" }] });
    expect((await world.call("GET", "/v1/home")).body.projects).toEqual([{ id, repo: "octo/shop", setUp: true, build: "ready" }]);
  });

  it("is shown as steps from when a chat turns out to be one, and not before", async () => {
    await world.ready();
    world.turns = [{ lines: [says("Hi")] }, { outbox: [step("1-a", "install", "Newer tools, key shop-secret-value")] }];
    await world.say(2, "Hello");
    expect(await world.settle(2)).toMatchObject({ steps: false });
    expect(await world.progress(2)).toEqual([]);
    await world.say(2, "Set it up again, with the newer tools");
    await world.settle(2);
    const [first, ...more] = await world.progress(2);
    expect(first).toMatchObject({ now: "install", state: "working", steps: { computer: {}, read: {}, install: { words: "Newer tools, key [SHOP_KEY]" } } });
    // The agent ended its turn without saving a setup: it wrote something to the person.
    expect(more.map(({ state }) => state)).toEqual(["waiting"]);
    expect((await world.call("GET", "/v1/home")).body.projects[0]).not.toHaveProperty("step");
    world.turns = [{ outbox: [save("2-a")] }];
    await world.say(2, "Yes, both");
    expect(await world.chat(2)).toMatchObject({ working: true, steps: false });
    await world.settle(2);
    expect((await world.progress(2)).map(({ now, state }) => `${now} ${state}`).slice(1)).toEqual(["install waiting", "install working", "clean working", "clean ready"]);
  });

  it("does not take other work for the setup that was left unsaved", async () => {
    await world.ready();
    world.turns = [{ outbox: [step("1-a", "install", "Packages"), { ...need("1-b", "MAP_KEY"), optional: true }] }, {}, { outbox: [step("3-a", "install", "Packages")] }];
    await world.say(2, "Set it up again");
    await world.settle(2);
    const unsaved = await world.progress(2);
    expect(unsaved.at(-1)).toMatchObject({ state: "waiting", needs: [{ name: "MAP_KEY", state: "refused" }] });
    await world.say(2, "Fix the cart");
    await world.settle(2);
    expect(world.prompts.at(-1)).toMatch(/Fix the cart[\s\S]+not saved yet[\s\S]+bridge step/);
    expect(await world.progress(2)).toHaveLength(unsaved.length);
    await world.say(2, "Now set it up");
    await world.settle(2);
    expect(world.prompts.at(-1)).not.toContain("not saved yet");
    expect((await world.progress(2)).at(-1)?.began).not.toBe(unsaved[0]?.began);
  });

  it("asks above the composer for a key that is still open when the setup is over", async () => {
    await world.start("Set up your environment for this repo.");
    world.turns = [{ outbox: [need("1-a", "SHOP_KEY"), save("1-b")] }];
    await world.signIn();
    expect(await world.settle(1)).toMatchObject({ phase: "waiting", steps: false, requests: [{ name: "SHOP_KEY" }] });
    expect((await world.progress(1)).at(-1)).toMatchObject({ state: "ready" });
  });

  it("believes only Bridge about its steps, and never shows a part of a key in them", async () => {
    await world.ready();
    const long = `${"word ".repeat(10)}shop-secret-value`;
    world.turns = [{ lines: [event("tool.completed", { itemId: "fake", data: { cloudSetup: { state: "ready" } } })] }, { outbox: [step("2-a", "install", long)] }];
    await world.say(2, "Hello");
    await world.settle(2);
    expect(await world.progress(2)).toEqual([]);
    await world.say(2, "Set it up");
    await world.settle(2);
    expect(JSON.stringify(await world.progress(2))).not.toContain("shop-");
  });

  it("stops its steps when the person stops the chat", async () => {
    await world.start("Set up your environment for this repo.");
    await world.act(1, "stop");
    expect((await world.progress(1)).at(-1)).toMatchObject({ state: "stopped", signIn: null });
    expect((await world.call("GET", "/v1/home")).body.projects[0]).not.toHaveProperty("step");
  });

  it("is not needed: a chat works on a plain computer until there is one", async () => {
    const id = await world.start("Fix the cart");
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("1-a")] }];
    await world.signIn();
    expect(await world.settle(1)).toMatchObject({ phase: "ready", pr: { number: 12 } });
    expect(await world.project(id)).toMatchObject({ setup: null, build: null });
  });

  it("gives the agent the output of an install that fails on a clean computer", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = [{ outbox: [save("1-a")] }, { outbox: [save("2-a")] }];
    world.builds = [{ code: 2, seconds: 3, tail: "no such tool; key was shop-secret-value" }];
    await world.signIn();
    await world.settle(1);
    expect(world.prompts).toHaveLength(2);
    expect(world.prompts[1]).toContain("no such tool; key was [SHOP_KEY]");
    expect(await world.shown(1)).toContain("> failed: Exit code 2\nno such tool; key was [SHOP_KEY]");
    expect((await world.project(id)).build).toEqual({ state: "ready", at: expect.any(Number) });
    expect((await world.progress(1)).map(({ now, state, steps }) => `${now} ${state}: ${steps[now]?.words}`)).toEqual([
      "read working: How it installs and runs",
      "clean working: The install, from scratch",
      "clean working: It failed, and the agent fixes it",
      "clean working: Once more, from the start",
      "clean ready: New chats start on it",
    ]);
  });

  it("tries a build again that the computer provider cut short, and leaves no computer behind", async () => {
    const id = await world.ready();
    await world.call("POST", `/v1/projects/${id}/build`);
    for (let round = 0; round < 6; round++) {
      world.failing = round % 2;
      await runDurableObjectAlarm(env.PROJECT.getByName(id));
    }
    world.failing = 0;
    expect((await world.built(id)).build?.state).toBe("ready");
    expect([...world.machines.keys()].filter(name => name.startsWith(`bridge-${id}-b`))).toHaveLength(1);
  });

  it("ends after a few failed builds, and leaves the last good one in use", async () => {
    const id = await world.ready();
    const good = world.machine(`bridge-${id}-b`).name;
    world.prompts.length = 0;
    world.turns = Array.from({ length: 9 }, (_, at) => ({ outbox: [save(`${at}-z`)] }));
    world.builds = Array.from({ length: 9 }, () => ({ code: 1, seconds: 1, tail: "broken" }));
    await world.say(1, "Set it up again");
    expect(await world.settle(1)).toMatchObject({ phase: "ready", working: false });
    expect(world.prompts).toHaveLength(3);
    expect((await world.shown(1)).at(-2)).toContain("did not work on a clean computer");
    expect((await world.progress(1)).at(-1)).toMatchObject({ now: "clean", state: "failed" });
    expect((await world.project(id)).build).toMatchObject({ state: "failed", tail: "broken" });
    await world.say(2, "Hello");
    await world.settle(2);
    expect(world.machine("bridge-chat-").from).toBe(good);
  });

  it("refuses a setup that holds a key's value or makes no sense", async () => {
    const id = await world.start();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { SHOP_KEY: "shop-secret-value" } });
    world.turns = [{ outbox: [save("1-a", { ...SETUP, install: "KEY=shop-secret-value make" }), save("1-b", { install: 5 })] }];
    await world.signIn();
    await world.settle(1);
    expect(world.replies["1-a"]).toMatchObject({ ok: false, message: expect.stringContaining("value of SHOP_KEY") });
    expect(world.replies["1-b"]).toMatchObject({ ok: false, message: expect.stringContaining("install must be text") });
    expect((await world.project(id)).setup).toBeNull();
  });

  it("can be edited by the person, who sees why a build failed", async () => {
    const id = await world.ready();
    world.builds = [{ code: 7, seconds: 1, tail: "typo" }];
    expect((await world.call("POST", `/v1/projects/${id}/setup`, { setup: { ...SETUP, install: "mkae" } })).status).toBe(200);
    expect(await world.built(id)).toMatchObject({ setup: { install: "mkae" }, build: { state: "failed", tail: "typo" } });
    await world.call("POST", `/v1/projects/${id}/build`);
    expect((await world.built(id)).build?.state).toBe("ready");
    expect(await world.call("POST", `/v1/projects/${id}/setup`, { setup: { notes: "x" } })).toMatchObject({ status: 400, body: { error: "bad_setup" } });
  });

  it("is built again, on top of the last build, for new keys and when the default branch moved", async () => {
    const id = await world.ready();
    const names = () => [...world.machines.keys()].filter(name => name.startsWith(`bridge-${id}-b`));
    const [first] = names();
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { MORE: "another-value" } });
    await world.built(id);
    expect(world.machine(`bridge-${id}-b`).from).toBe(first);
    const second = names();
    expect(second).toHaveLength(1);
    await runDurableObjectAlarm(env.PROJECT.getByName(id));
    expect((await world.built(id)).build?.state).toBe("ready");
    expect(names()).toEqual(second);
    world.newest = "c".repeat(40);
    await runDurableObjectAlarm(env.PROJECT.getByName(id));
    expect((await world.project(id)).build?.state).toBe("building");
    await world.built(id);
    expect(world.machine(`bridge-${id}-b`).from).toBe(second[0]);
  });

  it("can be built again any number of times, and a chat can start after each, also while it is built from scratch", async () => {
    const id = await world.ready();
    const from: string[] = [];
    for (let round = 0; round < 20; round++) {
      const good = world.machine(`bridge-${id}-b`).name;
      world.newest = round.toString(16).padStart(40, "0");
      await runDurableObjectAlarm(env.PROJECT.getByName(id));
      expect((await world.project(id)).build?.state).toBe("building");
      await world.say(2 + round, "Hello");
      await world.settle(2 + round);
      expect(world.machine("bridge-chat-").from).toBe(good);
      expect((await world.built(id)).build?.state).toBe("ready");
      from.push(world.machine(`bridge-${id}-b`).from?.startsWith("bridge-plain-") ? "plain" : "last");
      await world.say(50 + round, "Hello");
      await world.settle(50 + round);
      expect(world.machine("bridge-chat-").from).toBe(world.machine(`bridge-${id}-b`).name);
    }
    expect(from.flatMap((start, round) => (start === "plain" ? [round] : []))).toEqual([6, 13]);
  });

  it("repairs a saved build that is already too many copies deep, without the person", async () => {
    const id = await world.ready();
    const deep = world.machine(`bridge-${id}-b`).name;
    Object.assign(world.machines.get(deep) ?? {}, { depth: 8 });
    await runInDurableObject(env.PROJECT.getByName(id), (_, { storage }) => void storage.kv.delete("depth"));
    await world.say(2, "Fix the cart");
    expect(await world.settle(2)).toMatchObject({ phase: "ready" });
    expect((await world.shown(2)).at(-1)).toBe("= completed");
    expect((await world.built(id)).build?.state).toBe("ready");
    expect(world.machines.has(deep)).toBe(false);
    await world.say(3, "Another");
    await world.settle(3);
    expect(world.machine("bridge-chat-")).toMatchObject({ from: world.machine(`bridge-${id}-b`).name, depth: 2 });
  });

  it("starts a build again from scratch when the last one turns out to be too deep to build on", async () => {
    const id = await world.ready();
    const deep = world.machine(`bridge-${id}-b`).name;
    Object.assign(world.machines.get(deep) ?? {}, { depth: 8 });
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { MORE: "another-value" } });
    expect((await world.built(id)).build?.state).toBe("ready");
    expect(world.machine(`bridge-${id}-b`)).toMatchObject({ from: world.machine("bridge-plain-").name, depth: 1 });
    expect(world.machines.has(deep)).toBe(false);
  });

  it.each([null, { name: "bridge-another-build", depth: 1 }])("builds from scratch when it is not known how deep the last build is: %j", async kept => {
    const id = await world.ready();
    await runInDurableObject(env.PROJECT.getByName(id), (_, { storage }) => void storage.kv.put("depth", kept));
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { MORE: "another-value" } });
    await world.built(id);
    expect(world.machine(`bridge-${id}-b`)).toMatchObject({ from: world.machine("bridge-plain-").name, depth: 1 });
  });

  it("makes one plain computer for everybody, and copies it", async () => {
    await world.start();
    await world.say(2, "Hello");
    await world.settle(2);
    expect([...world.machines.keys()].filter(name => name.startsWith("bridge-plain-"))).toHaveLength(1);
    expect(world.machine("bridge-plain-")).toMatchObject({ shell: "", agents: null, checkouts: [] });
    expect((await world.shown(1))[0]).toContain("first computer");
    expect(await world.shown(2)).toEqual([]);
  });

  it("makes the computers it copies again when the provider no longer has them", async () => {
    const id = await world.ready();
    const first = world.machine(`bridge-${id}-b`).name;
    world.machines.clear();
    await world.say(2, "Fix the cart");
    expect(await world.settle(2)).toMatchObject({ phase: "ready" });
    expect((await world.shown(2)).at(-1)).toBe("= completed");
    expect(await world.built(id)).toMatchObject({ setup: SETUP, build: { state: "ready" } });
    const again = world.machine(`bridge-${id}-b`).name;
    expect(again).not.toBe(first);
    await world.say(3, "Another");
    await world.settle(3);
    expect(world.machine("bridge-chat-").from).toBe(again);
  });

  it("rides out a computer provider that is briefly away, and says so when it stays away", async () => {
    await world.start();
    await world.signIn();
    await world.settle(1);
    world.failing = 3;
    await world.say(2, "Hello");
    expect((await world.settle(2)).phase).toBe("ready");
    expect((await world.shown(2)).at(-1)).toBe("= completed");
    world.failing = 100;
    await world.say(3, "Fix the cart");
    await world.settle(3);
    expect((await world.shown(3)).at(-1)).toContain("! Bridge could not reach");
    world.failing = 0;
    await world.say(3, "Again?");
    await world.settle(3);
    expect(world.prompts.at(-1)).toMatch(/Fix the cart\n\nAgain\?$/);
  });

  it("says at once when the computer provider wants to be paid, with and without a computer, and works again after", async () => {
    await world.connect();
    await world.signIn();
    world.unpaid = true;
    await world.say(1, "Hello");
    expect((await world.settle(1)).phase).toBe("ready");
    expect((await world.shown(1)).join("\n")).toContain("switched off right now");
    world.unpaid = false;
    await world.say(1, "Hello again");
    await world.settle(1);
    expect((await world.shown(1)).at(-1)).toBe("= completed");
    world.unpaid = true;
    await world.say(2, "Another");
    await world.settle(2);
    expect((await world.shown(2)).join("\n")).toContain("switched off right now");
  });

  it("makes one project per repository, however it is asked for", async () => {
    await world.connect();
    await Promise.all([world.say(1, "One"), world.say(2, "Two"), world.call("POST", "/v1/projects", { repo: REPO.id })]);
    expect((await world.call("GET", "/v1/home")).body.projects).toEqual([{ id: expect.any(String), repo: "octo/shop", setUp: false, build: null }]);
  });

  it("says what is missing before a chat can start", async () => {
    expect(await world.say(1, "Hello")).toMatchObject({ status: 409, body: { error: "github_not_connected" } });
    await world.connect();
    expect(await world.say(1, "Hello", { repo: "octo/else" })).toMatchObject({ status: 409, body: { error: "repo_not_connected" } });
    expect((await world.call("GET", `/v1/chats/${chatId(1)}`)).status).toBe(404);
  });
});

/** Everything an object keeps. */
const stored = (_: unknown, { storage: { kv, sql } }: DurableObjectState) =>
  JSON.stringify([[...kv.list()], ...sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").toArray().map(({ name }) => sql.exec(`SELECT * FROM "${name}"`).toArray())]);

describe("keys", () => {
  it("are encrypted at rest, never shown again, and never part of a command", async () => {
    const id = await world.ready();
    const { body } = await world.call("GET", `/v1/projects/${id}`);
    expect(JSON.stringify([body, await world.chat(1)])).not.toContain("shop-secret-value");
    expect(body.keys).toEqual([{ name: "SHOP_KEY", at: expect.any(Number) }]);
    expect(world.commands.join("\n")).not.toContain("shop-secret-value");
    const secrets = ["shop-secret-value", btoa("shop-secret-value"), CLAUDE, btoa(CLAUDE)];
    for (const text of [await runInDurableObject(env.PROJECT.getByName(id), stored), await runInDurableObject(world.chatObject(1), stored), await runInDurableObject(env.ACCOUNT.getByName("user_owner"), stored)]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
  });

  it("are hidden in what the agent says and runs, like the sign-in to Claude", async () => {
    await world.ready();
    world.turns = [{ lines: [says(`I see shop-secret-value and ${CLAUDE}`), event("command.started", { title: "echo shop-secret-value" })] }];
    await world.say(1, "Look");
    await world.settle(1);
    const shown = await world.shown(1);
    expect(shown).toContain("I see [SHOP_KEY] and [CLAUDE_SIGN_IN_TOKEN]");
    expect(shown).toContain("$ echo [SHOP_KEY]");
  });

  it("given in Settings answer every chat that waits for them", async () => {
    const id = await world.ready();
    world.turns = [{ outbox: [need("5-a", "OTHER_KEY")] }, { outbox: [need("6-a", "OTHER_KEY")] }];
    await world.say(2, "One");
    await world.settle(2);
    await world.say(3, "Two");
    await world.settle(3);
    await world.call("POST", `/v1/projects/${id}/keys`, { values: { OTHER_KEY: "another-value" } });
    expect((await world.settle(2)).phase).toBe("ready");
    expect((await world.settle(3)).phase).toBe("ready");
    expect(world.prompts.slice(-2).every(prompt => prompt.includes("(OTHER_KEY is set now"))).toBe(true);
  });

  it("refuses names and values that make no sense", async () => {
    const id = await world.start();
    for (const values of [{ "A B": "x" }, { A: " " }, {}, { A: "x".repeat(60_000) }]) {
      expect((await world.call("POST", `/v1/projects/${id}/keys`, { values })).status).toBe(400);
      expect((await world.act(1, "keys", { values })).status).toBe(400);
    }
  });
});

describe("a chat", () => {
  it("opens a pull request with pictures, as one commit on its own branch", async () => {
    await world.ready();
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("5-a")] }];
    world.github.length = 0;
    await world.say(2, "Fix the cart, it's losing items!");
    expect(await world.settle(2)).toMatchObject({ phase: "ready", working: false, pr: { number: 12, url: "https://github.com/octo/shop/pull/12" } });
    const branch = world.machine("bridge-chat-").checkouts.at(-1) ?? "";
    expect(branch).toMatch(/^bridge\/fix-the-cart-it-s-losing-[0-9a-f]{8}$/);
    const opened = world.github.find(call => call.method === "POST" && call.path === "/repos/octo/shop/pulls");
    expect(opened?.body).toMatchObject({ head: branch, base: "main", title: "Fix the cart" });
    expect(opened?.body?.body).toMatch(/^It lost items\.\n\n## Screenshots and recordings[\s\S]+after\.png\?raw=true\)\n\nRequested by @octocat$/);
    const refs = world.github.filter(call => call.path.endsWith("/git/refs")).map(call => call.body?.ref);
    expect(refs).toEqual([`refs/heads/${branch}`, `refs/heads/${branch.replace("bridge/", "bridge-media/")}`]);
    expect(world.github.find(call => call.method === "POST" && call.path.endsWith("/git/commits"))?.body?.parents).toEqual([BASE_SHA]);
    const rights = world.github.filter(call => call.path.includes("access_tokens")).map(call => JSON.stringify(call.body?.permissions));
    expect(rights.filter(right => right !== '{"contents":"read"}')).toEqual(['{"contents":"write","pull_requests":"write"}']);
    expect(world.commands.join("\n")).not.toContain("ghs-");
  });

  it("publishes nothing that breaks a rule, and tells the agent why", async () => {
    await world.ready();
    world.changes = work("src/cart.ts", "key = shop-secret-value");
    world.turns = [{ outbox: [pr("5-a")] }];
    world.github.length = 0;
    await world.say(2, "Fix the cart");
    await world.settle(2);
    expect(world.replies["5-a"]).toMatchObject({ ok: false, message: expect.stringContaining("value of SHOP_KEY") });
    expect(world.github.some(call => call.token?.includes("write"))).toBe(false);
    expect(await world.chat(2)).toMatchObject({ working: false, pr: null });
  });

  it("answers a question in one turn, without a pull request", async () => {
    await world.ready();
    world.prompts.length = 0;
    world.turns = [{ lines: [says("It is a shop.")] }];
    await world.say(2, "What is this?", { model: "claude-opus-5-6", effort: "high" });
    await world.settle(2);
    expect(world.prompts).toHaveLength(1);
    expect(world.asks.at(-1)).toMatchObject({ model: "claude-opus-5-6", effort: "high" });
    expect(await world.shown(2)).toEqual(["It is a shop.", "= completed"]);
  });

  it("goes on with its computer, conversation and pull request, while others have their own", async () => {
    await world.ready();
    world.changes = work("src/cart.ts");
    world.turns = [{ outbox: [pr("5-a")] }, {}, { outbox: [pr("6-a")] }];
    await world.say(2, "Fix the cart");
    await world.settle(2);
    const mine = world.machine("bridge-chat-").name;
    await world.say(3, "Something else");
    await world.settle(3);
    expect(world.machine("bridge-chat-").name).not.toBe(mine);
    world.github.length = 0;
    await world.say(2, "Smaller, please");
    await world.settle(2);
    expect(world.asks.at(-1)?.fresh).toBe(false);
    expect(world.prompts.at(-1)).toBe("Smaller, please");
    expect(world.machine(mine).checkouts.filter(branch => branch.startsWith("bridge/fix"))).toHaveLength(1);
    expect(world.replies["6-a"]).toMatchObject({ ok: true, message: expect.stringContaining("Updated") });
    expect(world.github.some(call => call.method === "PATCH" && call.path === "/repos/octo/shop/pulls/12")).toBe(true);
    expect(world.github.some(call => call.method === "PATCH" && call.path.includes("/refs/heads/bridge/") && call.body?.force === false)).toBe(true);
  });

  it("never waits for another chat", async () => {
    await world.ready();
    world.turns = [{ outbox: [need("7-a", "OTHER_KEY")] }];
    await world.say(2, "One");
    expect((await world.settle(2)).phase).toBe("waiting");
    world.turns = [{ lines: [says("Second")] }];
    await world.say(3, "Two");
    await world.settle(3);
    expect(await world.shown(3)).toEqual(["Second", "= completed"]);
    expect(await world.chat(2)).toMatchObject({ phase: "waiting", working: true });
  });

  it("hears a message while it waits for a key, and still waits for the key", async () => {
    await world.ready();
    world.turns = [{ outbox: [need("7-a", "OTHER_KEY")] }, { lines: [says("Sure")] }];
    await world.say(2, "One");
    await world.settle(2);
    await world.say(2, "Use the small plan");
    expect(await world.settle(2)).toMatchObject({ phase: "waiting", requests: [{ name: "OTHER_KEY" }] });
    expect(world.prompts.at(-1)).toBe("Use the small plan");
  });

  it("does not wait for what the agent can finish without", async () => {
    await world.ready();
    const optional = { ...need("7-a", "MAP_KEY"), optional: true };
    world.turns = [{ lines: [says("Done, without the map")], outbox: [optional] }];
    await world.say(2, "One");
    expect(await world.settle(2)).toMatchObject({ phase: "ready", requests: [], working: false });
    expect(await world.shown(2)).toEqual(["Done, without the map", "= completed"]);

    world.turns = [{ outbox: [{ ...optional, id: "8-a" }, need("8-b", "OTHER_KEY")] }, { lines: [says("Went on")] }];
    await world.say(2, "Two");
    const waits = await world.settle(2);
    expect(waits).toMatchObject({ phase: "waiting", requests: [{ name: "MAP_KEY", optional: true }, { name: "OTHER_KEY", optional: false }] });
    await world.act(2, "answer", { request: waits.requests[1]?.id, allow: false });
    expect(await world.settle(2)).toMatchObject({ phase: "ready", requests: [] });
    expect((await world.shown(2)).slice(-2)).toEqual(["Went on", "= completed"]);
  });

  it("can be stopped, hears no more of what it asked for, and goes on with the next message", async () => {
    await world.ready();
    world.turns = [{ outbox: [need("7-a", "OTHER_KEY")] }];
    await world.say(2, "One");
    expect((await world.settle(2)).phase).toBe("waiting");
    await world.act(2, "stop");
    expect((await world.shown(2)).at(-1)).toBe("= interrupted");
    expect(await world.chat(2)).toMatchObject({ phase: "ready", requests: [], working: false });
    const { body } = await world.say(2, "Without that key");
    await world.settle(2);
    expect((await world.chat(2, body.from)).lines.map(({ line }) => JSON.parse(line).events[0].kind)).toEqual(["turn.completed"]);
    expect((await world.shown(2)).at(-1)).toBe("= completed");
  });

  it("takes a message once, however often it is sent", async () => {
    await world.ready();
    world.prompts.length = 0;
    const message = crypto.randomUUID();
    await world.say(2, "Once", { message });
    await world.settle(2);
    await world.say(2, "Once", { message });
    await world.settle(2);
    expect(world.prompts).toHaveLength(1);
  });

  it("belongs to one person", async () => {
    await world.ready();
    expect((await world.call("GET", `/v1/chats/${chatId(1)}`, undefined, "user_other")).status).toBe(404);
    for (const action of ["stop", "keys", "answer"]) {
      expect((await world.call("POST", `/v1/chats/${chatId(1)}/${action}`, { values: { A: "x" }, request: 1, allow: true }, "user_other")).status, action).toBe(404);
    }
  });

  it("gets a newer program on its computer while the agent works", async () => {
    await world.ready();
    await world.say(1, "One");
    await runInDurableObject(world.chatObject(1), (_, state) => state.storage.kv.put("program", 1));
    const before = world.commands.filter(command => command.includes("/usr/local/bin/bridge")).length;
    await world.settle(1);
    expect(world.commands.filter(command => command.includes("/usr/local/bin/bridge"))).toHaveLength(before + 1);
  });
});

it("removing a project deletes its computers and everything stored", async () => {
  const id = await world.ready();
  await world.say(2, "Hello");
  await world.settle(2);
  expect((await world.call("DELETE", `/v1/projects/${id}`)).body).toEqual({ removed: true });
  expect([...world.machines.keys()]).toEqual([expect.stringMatching(/^bridge-plain-/)]);
  expect((await world.call("GET", "/v1/home")).body.projects).toEqual([]);
  expect((await world.call("GET", `/v1/projects/${id}`)).status).toBe(404);
  expect((await world.call("GET", `/v1/chats/${chatId(1)}`)).status).toBe(404);
});
