/** The agent whose MCP connection a personal app uses, as the person knows it. */
const CONNECTION_LABELS: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", cursor: "Cursor" };
export const connectionLabel = (harness: string) => CONNECTION_LABELS[harness] ?? harness;

/** What the person should know about a connection that is not a direct call. */
export const connectionNote = (harness: string): string | undefined => harness === "opencode"
  ? "Less safe: this app runs through OpenCode, whose code mode can also make network requests Bridge cannot approve. Bridge still allows only the exact MCP call shown; use it at your own discretion. Each call uses a model turn, so it is slower, and its tools are not verified."
  : undefined;

/** Whether the app's connection runs only once the person has turned on
 *  personal apps through OpenCode (Settings, Permissions). */
export const needsOpencodeOptIn = (harness: string) => harness === "opencode";

/** In a preview, where a write is only ever simulated. */
export const PREVIEW_READS_UNAVAILABLE = "Live reads run only in the Bridge Mac app, where a preview cannot reach the network. Writes are still simulated here: nothing is sent.";
/** In a saved app, where a write the person approves is real. */
export const LIVE_READS_UNAVAILABLE = "Live reads run only in the Bridge Mac app, where an app cannot reach the network. Writes still ask first, and approving one sends a real request.";
/** The host's own words for a simulated write, whatever the view displays. */
export const NOTHING_SENT = "Preview only · Nothing sent";

/**
 * A personal app's connection as the wire names it: the agent, its account
 * (absent for the person's own login), the project folder the server is
 * configured in (absent for a user-wide server) and the server. Ids and a
 * path only; nothing here is a credential.
 */
export type ConnectionIdentity = { harness: string; account?: string | null; cwd?: string | null; server: string };

/** The account in a sentence: "work", or "your own login". */
export const accountName = (account?: string | null) => account || "your own login";
/** The project in a sentence: its folder, or "user-wide". */
export const projectName = (cwd?: string | null) => cwd || "user-wide";

/** The whole connection in one phrase, for a write's review:
 *  "claude.ai Slack via Codex, work account, project /repo". */
export function connectionPhrase(connection: ConnectionIdentity): string {
  const account = connection.account ? `${connection.account} account` : "your own login";
  const project = connection.cwd ? `project ${connection.cwd}` : "user-wide";
  return `${connection.server} via ${connectionLabel(connection.harness)}, ${account}, ${project}`;
}

/** The parts of a connection that are not the defaults, short enough for a
 *  header or a row: "work account", "project repo". */
export function connectionExtras(connection: ConnectionIdentity): string[] {
  const extras: string[] = [];
  if (connection.account) extras.push(`${connection.account} account`);
  if (connection.cwd) extras.push(`project ${connection.cwd.split("/").filter(Boolean).pop() ?? connection.cwd}`);
  return extras;
}

/** One sentence for each part of the connection that changes. */
export function connectionChanges(before: ConnectionIdentity, after: ConnectionIdentity): string[] {
  const changes: string[] = [];
  if (before.harness !== after.harness) changes.push(`Agent changes from ${connectionLabel(before.harness)} to ${connectionLabel(after.harness)}.`);
  if (accountName(before.account) !== accountName(after.account)) changes.push(`Account changes from ${accountName(before.account)} to ${accountName(after.account)}.`);
  if (projectName(before.cwd) !== projectName(after.cwd)) changes.push(`Project changes from ${projectName(before.cwd)} to ${projectName(after.cwd)}.`);
  if (before.server !== after.server) changes.push(`Server changes from ${before.server} to ${after.server}.`);
  return changes;
}

const counted = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;
/** What an app may do, counted: "1 read, 2 writes". */
export const accessSummary = (app: { reads: string[]; writes: string[] }) => `${counted(app.reads.length, "read")}, ${counted(app.writes.length, "write")}`;
