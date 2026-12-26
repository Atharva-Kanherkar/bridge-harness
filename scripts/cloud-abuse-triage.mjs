#!/usr/bin/env node
// Operator triage for abuse reports on personal shared pages (A12) and on the
// public list of themes. Org reports go to that organization's admin console
// instead.
//
//   BRIDGE_CLOUD_URL=https://bridge-cloud-staging.agentclash.dev \
//   ABUSE_REVIEWER_SECRET=... node scripts/cloud-abuse-triage.mjs list [--status open|dismissed|actioned]
//   ... dismiss <report_id>
//   ... takedown <report_id> --reason "Phishing for bank logins"
//   ... themes
//   ... theme-remove <listing_id> --reason "Copied without a license"
//   ... theme-restore <listing_id>
//   ... theme-dismiss <listing_id>
//
// The secret is read from the environment only, never from an argument, so it
// stays out of shell history.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const usage = `usage: cloud-abuse-triage.mjs list [--status open|dismissed|actioned] [--artifact <art_id>] [--before <cursor>]
       cloud-abuse-triage.mjs dismiss <report_id>
       cloud-abuse-triage.mjs takedown <report_id> --reason "<why>"
       cloud-abuse-triage.mjs themes
       cloud-abuse-triage.mjs theme-remove <listing_id> --reason "<why>"
       cloud-abuse-triage.mjs theme-restore <listing_id>
       cloud-abuse-triage.mjs theme-dismiss <listing_id>
env:   BRIDGE_CLOUD_URL (https, or http on localhost), ABUSE_REVIEWER_SECRET`;

const FLAGS = { list: ["status", "artifact", "before"], dismiss: [], takedown: ["reason"], themes: [], "theme-remove": ["reason"], "theme-restore": [], "theme-dismiss": [] };
const REPORT_ID = /^arep_[A-Za-z0-9]{24}$/;
const ARTIFACT_ID = /^art_[A-Za-z0-9]{24}$/;
const LISTING_ID = /^thl_[a-f0-9]{32}$/;
const STATUSES = ["open", "dismissed", "actioned"];

/**
 * Strict: a flag's value may not be another flag, and an unknown flag, a
 * missing value, `--name=value` or a stray argument all answer null, which
 * prints the usage. A takedown is never sent on a misread command line.
 */
export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(FLAGS, command ?? "")) return null;
  const allowed = FLAGS[command];
  const flags = {};
  const positional = [];
  for (let at = 0; at < rest.length; at += 1) {
    const arg = rest[at];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = rest[at + 1];
    if (!allowed.includes(name) || Object.hasOwn(flags, name) || value === undefined || value.startsWith("--")) return null;
    flags[name] = value;
    at += 1;
  }
  if (command === "list") {
    const status = flags.status ?? "open";
    if (positional.length !== 0 || !STATUSES.includes(status)) return null;
    if (flags.artifact !== undefined && !ARTIFACT_ID.test(flags.artifact)) return null;
    return { command, status, artifact: flags.artifact ?? null, before: flags.before ?? null };
  }
  if (command === "themes") return positional.length === 0 ? { command } : null;
  // A report id, never a stray flag: `dismiss -h` must not send a request.
  const theme = command.startsWith("theme-");
  if (positional.length !== 1 || !(theme ? LISTING_ID : REPORT_ID).test(positional[0])) return null;
  if (command !== "takedown" && command !== "theme-remove") return { command, id: positional[0] };
  const reason = flags.reason?.trim();
  return reason ? { command, id: positional[0], reason } : null;
}

/** The cloud's origin; plain `http://` only for this machine, so the secret never crosses a network in the clear. */
export function cloudBase(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
  return url.origin;
}

/**
 * One line of text safe for a terminal: control characters (C0, DEL, C1,
 * so ANSI and OSC escapes too) and Bidi controls dropped and whitespace collapsed. Reports come
 * from anyone on the internet.
 */
export function printable(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    // Bidi marks, embeddings, overrides and isolates: a title must not reorder the rest of the line.
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** How `list` prints a report: every field through `printable`. */
export function formatReport(report) {
  const down = report.takedown_at ? " [taken down]" : "";
  const head = `${printable(report.id)}  ${printable(report.created_at)}  ${printable(report.reason).padEnd(10)}  ${printable(report.artifact_id)}  "${printable(report.title)}"${down}  (${printable(report.open_on_artifact)} open on this page)`;
  const detail = printable(report.detail).slice(0, 200);
  return detail ? `${head}\n    ${detail}` : head;
}

/** How `themes` prints a report. */
export function formatThemeReport(report) {
  const head = `${printable(report.listing_id)}  ${printable(report.created_at)}  ${printable(report.reason).padEnd(10)}  "${printable(report.name)}"`;
  const detail = printable(report.detail).slice(0, 200);
  return detail ? `${head}\n    ${detail}` : head;
}

/** The secret from the environment, trimmed: a trailing newline would make the header invalid. */
export function reviewerSecret(env) {
  return (env.ABUSE_REVIEWER_SECRET ?? "").trim();
}

/** The list route for `list`'s flags. */
export function listPath({ status, artifact, before }) {
  const query = new URLSearchParams({ status });
  if (artifact) query.set("artifact", artifact);
  if (before) query.set("before", before);
  return `/v1/ops/artifact-reports?${query}`;
}

/** Printed under a full page: how to reach the rest. */
export function moreLine(next) {
  return `More reports: rerun with --before '${printable(next)}'`;
}

async function call(base, secret, method, path, body) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json", "user-agent": "bridge-abuse-triage/1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status === 404) throw new Error("404: the route is off (ABUSE_REVIEWER_SECRET unset on the Worker or wrong here), or no such personal report");
  if (!response.ok) throw new Error(`${response.status}: ${text}`);
  return JSON.parse(text);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = cloudBase(process.env.BRIDGE_CLOUD_URL ?? "");
  const secret = reviewerSecret(process.env);
  if (!args || !base || !secret) {
    console.error(usage);
    process.exit(2);
  }
  if (args.command === "list") {
    const { reports, next_before: next } = await call(base, secret, "GET", listPath(args));
    if (reports.length === 0) return console.log(`No ${args.status} reports.`);
    for (const report of reports) console.log(formatReport(report));
    if (next) console.log(moreLine(next));
    return;
  }
  if (args.command === "themes") {
    const { reports } = await call(base, secret, "GET", "/v1/ops/theme-reports");
    if (reports.length === 0) return console.log("No open reports about themes.");
    for (const report of reports) console.log(formatThemeReport(report));
    return;
  }
  if (args.command.startsWith("theme-")) {
    const action = args.command.slice("theme-".length);
    const { listing } = await call(base, secret, "POST", `/v1/ops/themes/${args.id}`, { action, ...(args.reason ? { reason: args.reason } : {}) });
    return console.log(`${listing.id} is now ${listing.state}.`);
  }
  const body = args.command === "dismiss" ? { action: "dismiss" } : { action: "takedown", reason: args.reason };
  const result = await call(base, secret, "POST", `/v1/ops/artifact-reports/${encodeURIComponent(args.id)}/resolve`, body);
  console.log(args.command === "dismiss" ? `Dismissed ${args.id}.` : result.taken_down ? `Took the page down; its open reports are actioned.` : `The page was already down; its open reports are actioned.`);
}

// Resolved the way Node resolves the entry module, so a path with spaces or a symlink still runs.
function entryUrl() {
  try {
    return process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
  } catch {
    // Imported with no script path on disk (a REPL, `node -e`): never the entry.
    return "";
  }
}
const invoked = entryUrl();
if (import.meta.url === invoked) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
