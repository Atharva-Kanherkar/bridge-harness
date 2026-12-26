import { bytesToBase64, base64ToBytes } from "./crypto";
import { github, GitHubError } from "./github";
import { keyIn, type KeyValues } from "./redact";

/** One changed file, as the computer reports it. Nothing in it is trusted. */
export interface ChangedFile {
  path: string;
  mode: string;
  status: string;
  /** Base64. Absent for a deleted file, and for anything that is not a plain file. */
  data?: string;
}

export interface Media {
  name: string;
  /** The video a preview was made from. */
  of?: string | null;
  /** Linked, not shown: GitHub plays no video from a repository. */
  hidden?: boolean;
  bytes: Uint8Array;
}

export interface PullRequest {
  repo: string;
  base: string;
  /** The commit the work started from. */
  baseSha: string;
  branch: string;
  title: string;
  body: string;
  files: ChangedFile[];
  media: Media[];
  requestedBy: string;
  /** Set when this work already has one, which is then updated on top of `sha`. */
  existing?: Published;
}

export interface Published {
  number: number;
  url: string;
  /** The last commit Bridge put on the branch. */
  sha: string;
}

/** A refusal the agent can act on. */
export class Refused extends Error {}

const MAX_FILES = 300;
const MAX_TITLE = 160;
const MAX_BODY = 40_000;

const KINDS: [RegExp, (bytes: Uint8Array) => boolean][] = [
  [/\.png$/i, bytes => starts(bytes, [0x89, 0x50, 0x4e, 0x47])],
  [/\.jpe?g$/i, bytes => starts(bytes, [0xff, 0xd8, 0xff])],
  [/\.gif$/i, bytes => starts(bytes, [0x47, 0x49, 0x46, 0x38])],
  [/\.webp$/i, bytes => starts(bytes, [0x52, 0x49, 0x46, 0x46])],
  [/\.webm$/i, bytes => starts(bytes, [0x1a, 0x45, 0xdf, 0xa3])],
  [/\.mp4$/i, bytes => starts(bytes.subarray(4), [0x66, 0x74, 0x79, 0x70])],
];
const starts = (bytes: Uint8Array, magic: number[]) => magic.every((value, at) => bytes[at] === value);

const latin = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

/**
 * Everything that must hold before a bot publishes work: this is the only way
 * code leaves a computer, so it reads the change itself rather than asking the
 * agent about it.
 */
export function checkPullRequest(request: PullRequest, keys: KeyValues): void {
  const { title, body, files, media } = request;
  if (!title.trim() || title.length > MAX_TITLE || /[\r\n]/.test(title)) throw new Refused(`the title must be one line of at most ${MAX_TITLE} characters`);
  if (!body.trim() || body.length > MAX_BODY) throw new Refused(`the description must have between 1 and ${MAX_BODY} characters`);
  if (files.length === 0) throw new Refused("there are no committed changes");
  if (files.length > MAX_FILES) throw new Refused(`the change touches more than ${MAX_FILES} files`);
  const inText = keyIn(`${title}\n${body}`, keys);
  if (inText) throw new Refused(`the title or description contains the value of ${inText}`);
  for (const file of files) {
    const parts = file.path.split("/");
    if (!file.path || file.path.startsWith("/") || parts.some(part => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git") || file.path.includes("\uFFFD")) {
      throw new Refused("a changed file has a name that cannot be published");
    }
    if (parts[0]?.toLowerCase() === ".github") throw new Refused(`${file.path} cannot be changed: what is under .github runs with the repository's own rights. Leave it out and describe the change you want there`);
    if (file.status === "D") continue;
    if (file.data === undefined || !["100644", "100755"].includes(file.mode)) throw new Refused(`${file.path} is a link or a submodule, and only plain files can be published`);
    const found = keyIn(`${file.path}\n${latin(base64ToBytes(file.data))}`, keys);
    if (found) throw new Refused(`${file.path} contains the value of ${found}. Remove it from every commit`);
  }
  if (media.length > 12) throw new Refused("attach at most 12 pictures or videos");
  for (const item of media) {
    if (!/^[\w .()-]{1,120}$/.test(item.name)) throw new Refused("a picture or video has a name with unusual characters");
    if (!KINDS.some(([name, matches]) => name.test(item.name) && matches(item.bytes))) throw new Refused(`${item.name} is not the kind of file its name says`);
    if (keyIn(latin(item.bytes), keys)) throw new Refused(`${item.name} contains the value of a key`);
  }
}

const label = (name: string) => name.replace(/\.preview\.gif$|\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").trim();

/** The pictures' own section, with a link to the full video under its preview. */
export function mediaSection(repo: string, sha: string, media: Media[]): string {
  const url = (name: string) => `https://github.com/${repo}/blob/${sha}/${encodeURIComponent(name)}?raw=true`;
  const shown = media.filter(item => !item.hidden);
  if (shown.length === 0) return "";
  const parts = shown.map(item => {
    const full = media.find(other => other.hidden && other.name === item.of);
    const name = label(item.of ?? item.name) || "screenshot";
    return `**${name}**${full ? ` ([full video](${url(full.name)}))` : ""}\n\n![${name}](${url(item.name)})`;
  });
  return `\n\n## Screenshots and recordings\n\n${parts.join("\n\n")}`;
}

/** Publishes the change as one commit by the App, which GitHub signs, and opens or updates its pull request. */
export async function publish(token: string, request: PullRequest): Promise<Published> {
  const at = `/repos/${request.repo}`;
  const blob = async (content: string) => (await github<{ sha: string }>("POST", `${at}/git/blobs`, token, { content, encoding: "base64" })).sha;
  const point = async (branch: string, sha: string) => {
    try {
      await github("PATCH", `${at}/git/refs/heads/${branch}`, token, { sha, force: true });
    } catch (error) {
      if (!(error instanceof GitHubError && (error.status === 422 || error.status === 404))) throw error;
      await github("POST", `${at}/git/refs`, token, { ref: `refs/heads/${branch}`, sha });
    }
  };

  const base = await github<{ tree: { sha: string } }>("GET", `${at}/git/commits/${request.baseSha}`, token);
  const tree: unknown[] = [];
  for (const file of request.files) {
    tree.push({ path: file.path, mode: file.status === "D" ? "100644" : file.mode, type: "blob", sha: file.status === "D" ? null : await blob(file.data ?? "") });
  }
  const { sha: treeSha } = await github<{ sha: string }>("POST", `${at}/git/trees`, token, { base_tree: base.tree.sha, tree });
  const commit = await github<{ sha: string }>("POST", `${at}/git/commits`, token, { message: request.title, tree: treeSha, parents: [request.existing?.sha ?? request.baseSha] });
  if (request.existing) {
    // Not forced: a commit somebody else added to the branch is never thrown away.
    await github("PATCH", `${at}/git/refs/heads/${request.branch}`, token, { sha: commit.sha, force: false }).catch(error => {
      if (error instanceof GitHubError && error.status === 422) throw new Refused("somebody else changed the branch of this pull request, so it was left alone. End your turn and tell the person");
      throw error;
    });
  } else {
    await point(request.branch, commit.sha);
  }

  let pictures = "";
  if (request.media.length > 0) {
    const entries: unknown[] = [];
    for (const item of request.media) entries.push({ path: item.name, mode: "100644", type: "blob", sha: await blob(bytesToBase64(item.bytes)) });
    const { sha: mediaTree } = await github<{ sha: string }>("POST", `${at}/git/trees`, token, { tree: entries });
    const shots = await github<{ sha: string }>("POST", `${at}/git/commits`, token, { message: `Pictures for ${request.branch}`, tree: mediaTree, parents: [] });
    await point(request.branch.replace(/^bridge\//, "bridge-media/"), shots.sha);
    pictures = mediaSection(request.repo, shots.sha, request.media);
  }

  const body = `${request.body.trim()}${pictures}\n\nRequested by @${request.requestedBy}`;
  const answer = request.existing
    ? await github<{ number: number; html_url: string }>("PATCH", `${at}/pulls/${request.existing.number}`, token, { title: request.title, body })
    : await github<{ number: number; html_url: string }>("POST", `${at}/pulls`, token, { title: request.title, head: request.branch, base: request.base, body });
  if (!request.existing) {
    await github("POST", `${at}/pulls/${answer.number}/requested_reviewers`, token, { reviewers: [request.requestedBy] }).catch(() => undefined);
  }
  return { number: answer.number, url: answer.html_url, sha: commit.sha };
}
