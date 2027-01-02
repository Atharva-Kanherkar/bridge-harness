import { parseAllowlist, verifyCaller } from "../../src/auth";
import { badRequest, errorResponse, HttpError, json, notFound, unauthorized } from "../../src/http";
import { membership } from "./access";
import { account } from "./account";
import { chat } from "./chat";
import { connect, connectRoute, isOneOf } from "./connect";
import { randomHex } from "./crypto";
import type { Env } from "./env";
import type { Repo } from "./github";
import { operator } from "./operator";
import { project } from "./project";
import type { Reply } from "./reply";
import { isAgent } from "../../../shared/cloud-projects/agents";
import { ACTIONS, can } from "../../../shared/cloud-projects/rights";
import type { HomeView } from "../../../shared/cloud-projects/view";

export { Account } from "./account";
export { Chat } from "./chat";
export { Operator } from "./operator";
export { Project } from "./project";

const MAX_BODY = 300_000;
const MAX_PROJECTS = 20;
/** The app's own ids for a chat and a message. */
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ORG = /^org_[0-9a-f]{32}$/;

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "too_large");
  if (!text) return {};
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    throw badRequest("json");
  }
  throw badRequest("json");
}

function field(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string") throw badRequest(name);
  return value;
}

const answer = ({ status, body }: Reply) => json(status, body);

async function home(env: Env, person: string): Promise<Response> {
  const mine = account(env, person);
  const [connection, ids, app, agents] = await Promise.all([mine.connection(), mine.projects(), operator(env).app(), mine.agents()]);
  const [projects] = await Promise.all([Promise.all(ids.map(id => project(env, id).brief())).then(all => all.filter(entry => entry !== null)), mine.freshen()]);
  const view: HomeView = {
    github: connection && { login: connection.login, repos: connection.repos.map(({ id, name, private: hidden }) => ({ id, name, private: hidden })) },
    canConnect: app !== null || isOneOf(env.OPERATORS, person),
    agents,
    projects,
  };
  return json(200, view);
}

async function createProject(env: Env, person: string, body: Record<string, unknown>): Promise<Response> {
  if (!env.SPRITES_TOKEN) throw new HttpError(503, "computers_unavailable");
  const mine = account(env, person);
  const found = await mine.repo(Number(body.repo));
  if (!found) throw new HttpError(404, "repo_not_connected");
  if ((await mine.projects()).length >= MAX_PROJECTS) throw new HttpError(409, "too_many_projects");
  return json(201, { id: await newProject(env, person, found) });
}

async function newProject(env: Env, person: string, { repo, login }: { repo: Repo; login: string }): Promise<string> {
  const id = await account(env, person).addProject(randomHex(10), repo.name);
  await project(env, id).create({ id, owner: person, login, repo });
  return id;
}

/** The project of the repository called `name`, made now if this is its first chat. */
async function projectOf(env: Env, person: string, name: string): Promise<string> {
  const mine = account(env, person);
  const wanted = name.toLowerCase();
  const ids = await mine.projects();
  const known = (await Promise.all(ids.map(id => project(env, id).brief()))).find(entry => entry?.repo.toLowerCase() === wanted);
  if (known) return known.id;
  if (!(await mine.connection())) throw new HttpError(409, "github_not_connected");
  const found = await mine.repoNamed(name);
  if (!found) throw new HttpError(409, "repo_not_connected");
  if (!env.SPRITES_TOKEN) throw new HttpError(503, "computers_unavailable");
  if (ids.length >= MAX_PROJECTS) throw new HttpError(409, "too_many_projects");
  return newProject(env, person, found);
}

const choice = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9][\w.:/@[\]-]{0,119}$/.test(value)) throw badRequest("model");
  return value;
};

const keyValues = ({ values }: Record<string, unknown>): Record<string, string | null> => {
  if (typeof values !== "object" || values === null || !Object.values(values).every(value => value === null || typeof value === "string")) throw badRequest("values");
  return values as Record<string, string | null>;
};

/** Signs one of the person's agents in, or forgets it. */
async function agentRoute(request: Request, env: Env, person: string, agent: string, action: string | undefined): Promise<Response> {
  if (!isAgent(agent) || (action !== undefined && action !== "forget")) throw notFound();
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const body = await readBody(request);
  const mine = account(env, person);
  if (action === "forget") {
    await mine.forgetAgent(agent);
    return json(200, {});
  }
  const { values } = body;
  if (typeof values !== "object" || values === null || Array.isArray(values)) throw badRequest("values");
  const problem = await mine.keepAgent(agent, field(body, "way"), values as Record<string, unknown>);
  return problem === null ? json(200, {}) : json(400, { error: "sign_in_refused", detail: problem });
}

async function chatRoute(request: Request, env: Env, url: URL, person: string, id: string, action: string | undefined): Promise<Response> {
  if (!ID.test(id)) throw notFound();
  const target = chat(env, person, id);
  if (request.method === "GET" && !action) {
    const after = url.searchParams.get("after");
    return answer(await target.read(person, after === null ? null : Math.max(0, Number.parseInt(after, 10) || 0)));
  }
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const body = await readBody(request);
  switch (action) {
    case undefined: {
      const { harness, pack = null } = body;
      if (!isAgent(harness)) throw badRequest("harness");
      if (typeof pack !== "object") throw badRequest("pack");
      const message = { id: field(body, "message"), text: field(body, "text"), harness, model: choice(body.model), effort: choice(body.effort), pack: JSON.stringify(pack) };
      if (!ID.test(message.id)) throw badRequest("message");
      if (!(await target.started())) {
        const owner = await projectOf(env, person, field(body, "repo"));
        await project(env, owner).addChat(id);
        await target.begin({ id, owner: person, project: owner });
      }
      return answer(await target.send(person, message));
    }
    case "stop":
      return answer(await target.stop(person));
    case "answer":
      if (typeof body.allow !== "boolean") throw badRequest("allow");
      return answer(await target.answer(person, Number(body.request), body.allow));
    case "keys":
      return answer(await target.setKeys(person, keyValues(body)));
    default:
      throw notFound();
  }
}

/** What the person may do in an organization, for something that has no team and that they did not make. */
async function rights(env: Env, person: string, org: string): Promise<Response> {
  const found = ORG.test(org) ? await membership(env, person, org) : null;
  if (!found) throw notFound();
  return json(200, { rights: Object.fromEntries(ACTIONS.map(action => [action, can(found.standing, action, {}, found.rules)])) });
}

async function projectRoute(request: Request, env: Env, person: string, id: string, action: string | undefined): Promise<Response> {
  if (!/^[0-9a-f]{20}$/.test(id)) throw notFound();
  const target = project(env, id);
  if (!action) {
    if (request.method === "GET") return answer(await target.read(person));
    if (request.method === "DELETE") return answer(await target.remove(person));
    throw new HttpError(405, "method_not_allowed");
  }
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const body = await readBody(request);
  switch (action) {
    case "keys":
      return answer(await target.setKeys(person, keyValues(body), null));
    case "sites": {
      if (!Array.isArray(body.sites) || !body.sites.every(site => typeof site === "string")) throw badRequest("sites");
      return answer(await target.setSites(person, body.sites));
    }
    case "setup":
      return answer(await target.setSetup(person, body.setup));
    case "build":
      return answer(await target.buildNow(person));
    default:
      throw notFound();
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const [head, second, third, fourth, extra] = url.pathname.split("/").slice(1);
  if (extra !== undefined) throw notFound();
  if (head === "health" && second === undefined) return json(200, { ok: true });
  if (head === "github" && second && third === undefined) return connectRoute(request, env, url, second);
  if (head !== "v1") throw notFound();

  const caller = await verifyCaller(request.headers.get("authorization"), parseAllowlist(env.WORKOS_CLIENT_IDS));
  if (!caller) throw unauthorized();
  const person = caller.personId;
  if (!isOneOf(env.ALLOWED_PEOPLE, person)) throw new HttpError(403, "not_open_yet");

  if (second === "home" && third === undefined && request.method === "GET") return home(env, person);
  if (second === "rights" && third && fourth === undefined && request.method === "GET") return rights(env, person, third);
  if (second === "github" && fourth === undefined && request.method === "POST") {
    if (third === "connect") return json(200, await connect(env, person, (await readBody(request)).more === true));
    if (third === "disconnect") {
      await account(env, person).disconnect();
      return json(200, {});
    }
  }
  if (second === "agents" && third) return agentRoute(request, env, person, third, fourth);
  if (second === "chats" && third) return chatRoute(request, env, url, person, third, fourth);
  if (second === "projects") {
    if (third) return projectRoute(request, env, person, third, fourth);
    if (request.method === "POST") return createProject(env, person, await readBody(request));
  }
  throw notFound();
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(error);
      console.log(JSON.stringify({ event: "error", error: error instanceof Error ? error.name : "unknown" }));
      return json(500, { error: "internal" });
    }
  },
} satisfies ExportedHandler<Env>;
