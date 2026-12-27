import { importPKCS8, SignJWT } from "jose";
import { base64ToBytes, bytesToBase64 } from "./crypto";
import { HttpError } from "../../src/http";

const API = "https://api.github.com";
const TIMEOUT_MS = 20_000;

/** The GitHub App a deployment acts as. Only the Operator object and this module see it. */
export interface App {
  id: number;
  slug: string;
  clientId: string;
  clientSecret: string;
  pem: string;
}

export interface Repo {
  id: number;
  /** `owner/name` */
  name: string;
  private: boolean;
  defaultBranch: string;
  sizeKb: number;
  installation: number;
}

export interface Connection {
  login: string;
  repos: Repo[];
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    /** GitHub's own words. Shown to the agent, never logged. */
    readonly reason: string,
  ) {
    super(`github ${status}`);
  }
}

export async function github<T>(method: string, path: string, token: string | null, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "bridge-projects",
        "x-github-api-version": "2022-11-28",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new GitHubError(0, "GitHub could not be reached");
  }
  const answer = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const message = (answer as { message?: unknown } | null)?.message;
    throw new GitHubError(response.status, typeof message === "string" ? message.slice(0, 300) : "no reason given");
  }
  return answer as T;
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  return length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
}

/** GitHub hands out PKCS#1 keys and Web Crypto reads PKCS#8, which is the same key with a short prefix. */
export function toPkcs8(pem: string): string {
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return pem;
  const inner = base64ToBytes(pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""));
  const rsa = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(inner.length)];
  const body = new Uint8Array([...rsa, ...octets, ...inner]);
  const outer = new Uint8Array([0x30, ...derLength(body.length), ...body]);
  return `-----BEGIN PRIVATE KEY-----\n${bytesToBase64(outer)}\n-----END PRIVATE KEY-----`;
}

async function appToken(app: App, now = Date.now()): Promise<string> {
  const seconds = Math.floor(now / 1000);
  return new SignJWT()
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(String(app.id))
    .setIssuedAt(seconds - 60)
    .setExpirationTime(seconds + 500)
    .sign(await importPKCS8(toPkcs8(app.pem), "RS256"));
}

/** A one-hour token for one repository, with only the rights the job needs. */
export async function repoToken(app: App, repo: Pick<Repo, "id" | "installation">, rights: "read" | "write"): Promise<string> {
  const permissions = rights === "read" ? { contents: "read" } : { contents: "write", pull_requests: "write" };
  const answer = await github<{ token: string }>("POST", `/app/installations/${repo.installation}/access_tokens`, await appToken(app), {
    repository_ids: [repo.id],
    permissions,
  });
  return answer.token;
}

export const endToken = (token: string): Promise<unknown> => github("DELETE", "/installation/token", token).catch(() => undefined);

export const authorizeUrl = (app: App, origin: string, state: string): string =>
  `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: app.clientId, redirect_uri: `${origin}/github/callback`, state })}`;

export const installUrl = (app: App, state: string): string => `https://github.com/apps/${app.slug}/installations/new?${new URLSearchParams({ state })}`;

export const byName = (repos: Repo[]): Repo[] => repos.toSorted((left, right) => left.name.localeCompare(right.name));

interface RawRepo {
  id: number;
  full_name: string;
  private: boolean;
  archived: boolean;
  default_branch: string;
  size: number;
  permissions?: { push?: boolean };
}

const asRepo = (repo: RawRepo, installation: number): Repo => ({ id: repo.id, name: repo.full_name, private: repo.private, defaultBranch: repo.default_branch, sizeKb: repo.size, installation });

const lookToken = async (app: App, installation: number) =>
  (await github<{ token: string }>("POST", `/app/installations/${installation}/access_tokens`, await appToken(app), { permissions: { metadata: "read" } })).token;

/** The repository called `name`, if the App is installed on it and `login` can push to it. */
export async function findRepo(app: App, login: string, name: string): Promise<Repo | null> {
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(name)) return null;
  try {
    const { id } = await github<{ id: number }>("GET", `/repos/${name}/installation`, await appToken(app));
    const token = await lookToken(app, id);
    const [repo, { permission }] = await Promise.all([
      github<RawRepo>("GET", `/repos/${name}`, token),
      github<{ permission: string }>("GET", `/repos/${name}/collaborators/${login}/permission`, token),
    ]);
    return !repo.archived && ["admin", "write"].includes(permission) ? asRepo(repo, id) : null;
  } catch (error) {
    if (error instanceof GitHubError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

/** The person's own repositories that the App can open now, for an App they let open all of them. */
export async function ownRepos(app: App, { login, repos }: Connection): Promise<Repo[]> {
  const own = (name: string) => name.toLowerCase().startsWith(`${login.toLowerCase()}/`);
  const installation = repos.find(repo => own(repo.name))?.installation;
  if (installation === undefined) return [];
  const token = await lookToken(app, installation);
  const found: Repo[] = [];
  for (let page = 1; page <= 10; page++) {
    const { repositories } = await github<{ repositories: RawRepo[] }>("GET", `/installation/repositories?per_page=100&page=${page}`, token);
    found.push(...repositories.filter(repo => !repo.archived && own(repo.full_name)).map(repo => asRepo(repo, installation)));
    if (repositories.length < 100) break;
  }
  return found;
}

/**
 * What the person behind an OAuth `code` may work on: repositories the App is
 * installed on, and that they can push to themselves. Their own token is used
 * for these reads and then given up; nothing keeps it.
 */
export async function readConnection(app: App, code: string): Promise<Connection> {
  const answer = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "bridge-projects" },
    body: JSON.stringify({ client_id: app.clientId, client_secret: app.clientSecret, code }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).then(response => response.json<{ access_token?: string }>());
  const token = answer.access_token;
  if (!token) throw new HttpError(400, "github_sign_in_failed");
  try {
    const user = await github<{ login: string }>("GET", "/user", token);
    const { installations } = await github<{ installations: { id: number }[] }>("GET", "/user/installations?per_page=100", token);
    const repos: Repo[] = [];
    for (const { id } of installations.slice(0, 20)) {
      for (let page = 1; page <= 10; page++) {
        const found = await github<{ repositories: RawRepo[] }>("GET", `/user/installations/${id}/repositories?per_page=100&page=${page}`, token);
        for (const repo of found.repositories) {
          if (repo.archived || !repo.permissions?.push) continue;
          repos.push(asRepo(repo, id));
        }
        if (found.repositories.length < 100) break;
      }
    }
    return { login: user.login, repos: byName(repos) };
  } finally {
    await fetch(`${API}/applications/${app.clientId}/token`, {
      method: "DELETE",
      headers: { authorization: `Basic ${btoa(`${app.clientId}:${app.clientSecret}`)}`, accept: "application/vnd.github+json", "user-agent": "bridge-projects" },
      body: JSON.stringify({ access_token: token }),
    }).catch(() => undefined);
  }
}
