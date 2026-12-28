import type { Computer } from "./computer";
import type { Env } from "./env";
import { endToken, github, GitHubError, repoToken, type App, type Repo } from "./github";
import { operator } from "./operator";

/** A stop the person sees, in words that say what to do. */
export class Problem extends Error {}

/** A repository this large is fetched without its full history. */
const LARGE_REPO_KB = 700_000;

export async function githubApp(env: Env): Promise<App> {
  const app = await operator(env).app();
  if (!app) throw new Problem("GitHub is not connected any more.");
  return app;
}

/** Does something with the newest commit of the default branch and a token that can only read this repository. */
async function reading<T>(env: Env, repo: Repo, action: (sha: string, token: string, app: App) => Promise<T>): Promise<T> {
  const app = await githubApp(env);
  let token: string | undefined;
  try {
    let sha: string;
    try {
      token = await repoToken(app, repo, "read");
      sha = (await github<{ object: { sha: string } }>("GET", `/repos/${repo.name}/git/ref/heads/${repo.defaultBranch}`, token)).object.sha;
    } catch (error) {
      if (error instanceof GitHubError && [401, 403, 404].includes(error.status)) throw new Problem(`Bridge can no longer read ${repo.name}. Connect GitHub again.`);
      throw error;
    }
    return await action(sha, token, app);
  } finally {
    if (token) await endToken(token);
  }
}

export const newestCommit = (env: Env, repo: Repo): Promise<string> => reading(env, repo, async sha => sha);

/** Puts the newest version of the repository on a computer, on a new branch, and says which commit that is. */
export const checkout = (env: Env, computer: Computer, repo: Repo, branch: string): Promise<string> =>
  reading(env, repo, async (sha, token, app) => {
    const bot = `${app.slug}[bot]`;
    await computer.checkout({ repo: repo.name, token, sha, branch, author: { name: bot, email: `${bot}@users.noreply.github.com` }, main: repo.defaultBranch, shallow: repo.sizeKb > LARGE_REPO_KB });
    return sha;
  });
