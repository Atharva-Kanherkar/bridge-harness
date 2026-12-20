#!/usr/bin/env node
// Operator triage for abuse reports on personal shared pages (A12). Org
// reports go to that organization's admin console instead.
//
//   BRIDGE_CLOUD_URL=https://bridge-cloud-staging.agentclash.dev \
//   ABUSE_REVIEWER_SECRET=... node scripts/cloud-abuse-triage.mjs list [--status open|dismissed|actioned]
//   ... dismiss <report_id>
//   ... takedown <report_id> --reason "Phishing for bank logins"
//
// The secret is read from the environment only, never from an argument, so it
// stays out of shell history.

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const usage = `usage: cloud-abuse-triage.mjs list [--status open|dismissed|actioned]
       cloud-abuse-triage.mjs dismiss <report_id>
       cloud-abuse-triage.mjs takedown <report_id> --reason "<why>"
env:   BRIDGE_CLOUD_URL (https, or http on localhost), ABUSE_REVIEWER_SECRET`;

const FLAGS = { list: ["status"], dismiss: [], takedown: ["reason"] };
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
    return positional.length === 0 && STATUSES.includes(status) ? { command, status } : null;
  }
  if (positional.length !== 1) return null;
  if (command === "dismiss") return { command, id: positional[0] };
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
 * so ANSI and OSC escapes too) dropped and whitespace collapsed. Reports come
 * from anyone on the internet.
 */
export function printable(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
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
  const secret = process.env.ABUSE_REVIEWER_SECRET ?? "";
  if (!args || !base || !secret) {
    console.error(usage);
    process.exit(2);
  }
  if (args.command === "list") {
    const { reports } = await call(base, secret, "GET", `/v1/ops/artifact-reports?status=${encodeURIComponent(args.status)}`);
    if (reports.length === 0) return console.log(`No ${args.status} reports.`);
    for (const report of reports) console.log(formatReport(report));
    return;
  }
  const body = args.command === "dismiss" ? { action: "dismiss" } : { action: "takedown", reason: args.reason };
  const result = await call(base, secret, "POST", `/v1/ops/artifact-reports/${encodeURIComponent(args.id)}/resolve`, body);
  console.log(args.command === "dismiss" ? `Dismissed ${args.id}.` : result.taken_down ? `Took the page down; its open reports are actioned.` : `The page was already down; its open reports are actioned.`);
}

// Resolved the way Node resolves the entry module, so a path with spaces or a symlink still runs.
const invoked = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === invoked) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
