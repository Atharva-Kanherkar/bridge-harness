import { parseAllowlist, verifyCaller } from "../../src/auth";
import { badRequest, errorResponse, HttpError, json, notFound, unauthorized } from "../../src/http";
import { account } from "./account";
import { connect, connectRoute, isOneOf } from "./connect";
import { randomHex } from "./crypto";
import type { Env } from "./env";
import { operator } from "./operator";
import { project, type Reply } from "./project";
import type { HomeView } from "../../../shared/cloud-projects/view";

export { Account } from "./account";
export { Operator } from "./operator";
export { Project } from "./project";

const MAX_BODY = 200_000;
const MAX_PROJECTS = 20;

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
  const [connection, ids, app] = await Promise.all([mine.connection(), mine.projects(), operator(env).app()]);
  const projects = (await Promise.all(ids.map(id => project(env, id).brief()))).filter(entry => entry !== null);
  const view: HomeView = {
    github: connection && { login: connection.login, repos: connection.repos.map(({ id, name, private: hidden }) => ({ id, name, private: hidden })) },
    canConnect: app !== null || isOneOf(env.OPERATORS, person),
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
  const id = randomHex(10);
  await mine.addProject(id);
  await project(env, id).create({ id, owner: person, login: found.login, repo: found.repo });
  return json(201, { id });
}

async function projectRoute(request: Request, env: Env, url: URL, person: string, id: string, action: string | undefined): Promise<Response> {
  if (!/^[0-9a-f]{20}$/.test(id)) throw notFound();
  const target = project(env, id);
  if (!action) {
    if (request.method === "GET") {
      const after = url.searchParams.get("after");
      return answer(await target.read(person, after === null ? null : Math.max(0, Number.parseInt(after, 10) || 0)));
    }
    if (request.method === "DELETE") return answer(await target.remove(person));
    throw new HttpError(405, "method_not_allowed");
  }
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const body = await readBody(request);
  switch (action) {
    case "claude":
      return answer(await target.signIn(person, body.code === undefined ? null : field(body, "code")));
    case "keys": {
      const { values } = body;
      if (typeof values !== "object" || values === null || !Object.values(values).every(value => value === null || typeof value === "string")) throw badRequest("values");
      return answer(await target.setKeys(person, values as Record<string, string | null>));
    }
    case "answer":
      return answer(await target.answer(person, Number(body.request), body.text === null ? null : field(body, "text")));
    case "sites": {
      if (!Array.isArray(body.sites) || !body.sites.every(site => typeof site === "string")) throw badRequest("sites");
      return answer(await target.setSites(person, body.sites));
    }
    case "tasks":
      return answer(await target.startTask(person, field(body, "text")));
    case "tell":
      return answer(await target.tell(person, field(body, "text")));
    case "stop":
      return answer(await target.stop(person));
    case "retry":
      return answer(await target.retry(person));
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
  if (second === "github" && fourth === undefined && request.method === "POST") {
    if (third === "connect") return json(200, await connect(env, person, (await readBody(request)).more === true));
    if (third === "disconnect") {
      await account(env, person).disconnect();
      return json(200, {});
    }
  }
  if (second === "projects") {
    if (third) return projectRoute(request, env, url, person, third, fourth);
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
