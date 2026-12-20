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

const usage = `usage: cloud-abuse-triage.mjs list [--status open|dismissed|actioned]
       cloud-abuse-triage.mjs dismiss <report_id>
       cloud-abuse-triage.mjs takedown <report_id> --reason "<why>"
env:   BRIDGE_CLOUD_URL, ABUSE_REVIEWER_SECRET`;

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(`--${name}`);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  const positional = rest.filter((value, i) => !value.startsWith("--") && !rest[i - 1]?.startsWith("--"));
  if (command === "list") return { command, status: flag("status") ?? "open" };
  if (command === "dismiss" && positional[0]) return { command, id: positional[0] };
  if (command === "takedown" && positional[0] && flag("reason")) return { command, id: positional[0], reason: flag("reason") };
  return null;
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
  const base = (process.env.BRIDGE_CLOUD_URL ?? "").replace(/\/$/, "");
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

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
