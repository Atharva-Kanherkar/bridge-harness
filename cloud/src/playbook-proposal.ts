/**
 * The `playbook_proposal` v1 an agent writes on an admin's Mac (#1440), and
 * its check. bridge-core `org_playbooks.rs` runs the same check before it
 * posts; both read `testing/fixtures/org-playbooks/validator-cases.json`, so
 * the two cannot drift.
 *
 * The check has two halves. `checkProposal` is the shape: exact keys, bounds,
 * no control characters. `judgeProposal` holds it against the context the
 * agent read: only the evidence and rules that context listed, nothing copied
 * from a string a device sent, and nothing that would make a team rule into a
 * supply-chain risk (a URL, an install command, shell that fetches or runs
 * code, credentials, an email or a person's label).
 */
import { digestHasEmail, labelsIn } from "./insights";

export const PROPOSAL_LIMITS = {
  title: 80,
  text: 600,
  reason: 300,
  why: 300,
  globs: 4,
  glob: 200,
  evidence: 5,
  tool: 128,
  /** A run of this many code points of an untrusted string, from a word start, may not reappear. */
  copied: 12,
} as const;

export const PROPOSAL_RULE_KINDS = ["code_prefer", "review_prefer", "review_avoid"] as const;
export type ProposalRuleKind = (typeof PROPOSAL_RULE_KINDS)[number];
export const PROPOSAL_METRIC_KINDS = ["tool_failure_rate", "turn_failure_rate", "denial_rate", "cost_per_session"] as const;
export type ProposalMetric = { kind: "tool_failure_rate"; tool: string } | { kind: Exclude<(typeof PROPOSAL_METRIC_KINDS)[number], "tool_failure_rate"> };

export interface PlaybookProposal {
  title: string;
  text: string;
  rule_kind: ProposalRuleKind;
  path_globs: string[];
  primary_metric: ProposalMetric | null;
  reason: string;
  evidence: string[];
  replaces: string | null;
}

export type CheckedProposal = { proposal: PlaybookProposal } | { none: string } | { error: string };

const EVIDENCE_LABEL = /^E([1-9]|1[0-9]|20)$/;
const LIVE_LABEL = /^L([1-9][0-9]?)$/;

/** Printable text of 1 to `max` UTF-16 units after trimming, a newline allowed where `multiline`. */
function text(value: unknown, max: number, multiline = false): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if ((code < 0x20 && !(multiline && code === 0x0a)) || code === 0x7f) return null;
  }
  return trimmed;
}

function exactly(value: unknown, required: readonly string[], optional: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object);
  if (!required.every((key) => key in object)) return null;
  if (!keys.every((key) => required.includes(key) || optional.includes(key))) return null;
  return object;
}

const KEYS = ["title", "text", "rule_kind", "reason", "evidence"] as const;
const OPTIONAL = ["path_globs", "primary_metric", "replaces"] as const;

/** A proposal's shape and bounds, trimmed; or `none` with why; or why it is refused. */
export function checkProposal(raw: unknown): CheckedProposal {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && "none" in raw) {
    const none = exactly(raw, ["none"], []);
    const why = none ? text(none.none, PROPOSAL_LIMITS.why) : null;
    return why === null ? { error: `An answer of none holds only "none": why, in at most ${PROPOSAL_LIMITS.why} characters.` } : { none: why };
  }
  const object = exactly(raw, KEYS, OPTIONAL);
  if (object === null) return { error: `The proposal must have exactly title, text, rule_kind, reason and evidence, and optionally path_globs, primary_metric and replaces.` };
  const title = text(object.title, PROPOSAL_LIMITS.title);
  if (title === null) return { error: `title: 1 to ${PROPOSAL_LIMITS.title} characters on one line.` };
  const body = text(object.text, PROPOSAL_LIMITS.text, true);
  if (body === null) return { error: `text: 1 to ${PROPOSAL_LIMITS.text} characters.` };
  const reason = text(object.reason, PROPOSAL_LIMITS.reason);
  if (reason === null) return { error: `reason: 1 to ${PROPOSAL_LIMITS.reason} characters on one line.` };
  const ruleKind = object.rule_kind;
  if (typeof ruleKind !== "string" || !(PROPOSAL_RULE_KINDS as readonly string[]).includes(ruleKind)) {
    return { error: `rule_kind: one of ${PROPOSAL_RULE_KINDS.join(", ")}.` };
  }
  let globs: string[] = [];
  if (object.path_globs !== undefined) {
    if (!Array.isArray(object.path_globs) || object.path_globs.length > PROPOSAL_LIMITS.globs) return { error: `path_globs: at most ${PROPOSAL_LIMITS.globs} paths.` };
    const checked = object.path_globs.map((glob) => text(glob, PROPOSAL_LIMITS.glob));
    if (checked.some((glob) => glob === null)) return { error: `path_globs: each a path of 1 to ${PROPOSAL_LIMITS.glob} characters.` };
    globs = checked as string[];
  }
  let metric: ProposalMetric | null = null;
  if (object.primary_metric !== undefined && object.primary_metric !== null) {
    const metricRaw = object.primary_metric as Record<string, unknown>;
    const kind = typeof metricRaw === "object" && !Array.isArray(metricRaw) ? metricRaw.kind : undefined;
    if (kind === "tool_failure_rate") {
      const shaped = exactly(metricRaw, ["kind", "tool"], []);
      const tool = shaped ? text(shaped.tool, PROPOSAL_LIMITS.tool) : null;
      if (tool === null) return { error: "primary_metric: tool_failure_rate names the tool." };
      metric = { kind, tool };
    } else if (typeof kind === "string" && (PROPOSAL_METRIC_KINDS as readonly string[]).includes(kind) && exactly(metricRaw, ["kind"], [])) {
      metric = { kind: kind as Exclude<ProposalMetric["kind"], "tool_failure_rate"> };
    } else {
      return { error: `primary_metric: one of ${PROPOSAL_METRIC_KINDS.join(", ")}.` };
    }
  }
  const evidence = object.evidence;
  if (!Array.isArray(evidence) || evidence.length === 0 || evidence.length > PROPOSAL_LIMITS.evidence) {
    return { error: `evidence: 1 to ${PROPOSAL_LIMITS.evidence} labels such as E1.` };
  }
  if (!evidence.every((label) => typeof label === "string" && EVIDENCE_LABEL.test(label))) return { error: "evidence: labels written E1 to E20." };
  if (new Set(evidence).size !== evidence.length) return { error: "evidence: each label once." };
  let replaces: string | null = null;
  if (object.replaces !== undefined && object.replaces !== null) {
    if (typeof object.replaces !== "string" || !LIVE_LABEL.test(object.replaces)) return { error: "replaces: a live rule's label such as L1." };
    replaces = object.replaces;
  }
  return {
    proposal: {
      title,
      text: body,
      rule_kind: ruleKind as ProposalRuleKind,
      path_globs: globs,
      primary_metric: metric,
      reason,
      evidence: evidence as string[],
      replaces,
    },
  };
}

/** What a proposal is held against: the labels its context listed, every string a device sent, and the tools it named. */
export interface ProposalContext {
  evidence: readonly string[];
  live: readonly string[];
  untrusted: readonly string[];
  /** The tools a `tool_failure_rate` metric may name: those the context listed. */
  tools: readonly string[];
}

export type RefusalKind = "label" | "url" | "email" | "person" | "install" | "shell" | "copied" | "secret";

export interface ProposalVerdict {
  ok: boolean;
  kind: RefusalKind | null;
  reason: string | null;
}

/** Lowercase with every run of whitespace one space. */
function normalized(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ");
}

const WORD = /[a-z0-9_]/;

/**
 * Whether `phrase` appears in `value` (already normalized) as words: the
 * character before it is not a letter, digit, `_` or `-` (unless `anywhere`),
 * and the one after it is not a letter, digit or `_`.
 */
function hasPhrase(value: string, phrase: string, anywhere = false): boolean {
  let from = 0;
  for (;;) {
    const at = value.indexOf(phrase, from);
    if (at < 0) return false;
    const before = at === 0 ? " " : (value[at - 1] ?? " ");
    const after = value[at + phrase.length] ?? " ";
    if ((anywhere || !(WORD.test(before) || before === "-")) && !WORD.test(after)) return true;
    from = at + 1;
  }
}

const URL_MARKS = ["http://", "https://", "ftp://", "file://", "www."];
const INSTALLS = [
  ...["npm", "pnpm", "yarn", "bun"].flatMap((manager) => ["install", "add", "i"].map((verb) => `${manager} ${verb}`)),
  "pip install",
  "pip3 install",
  "brew install",
  "cargo install",
  "go install",
  "gem install",
  "apt install",
  "apt-get install",
  "npx",
  "bunx",
  "pipx",
];
const SHELL_WORDS = ["sudo", "eval", "curl", "wget", "rm -rf", "chmod +x", "chmod 777"];
const SHELL_PIPES = ["|sh", "| sh", "|bash", "| bash", "|zsh", "| zsh"];
const SECRET_PREFIXES = ["sk-ant-", "sk-proj-", "ghp_", "gho_", "ghs_", "github_pat_", "xoxb-", "xoxp-", "glpat-", "akia"];
const TOKEN_BREAK = /[\s`'"(),;]+/;

function secretIn(value: string): boolean {
  if (value.includes("-----begin") && value.includes("private key")) return true;
  return value.split(TOKEN_BREAK).some((token) => token.length >= 20 && SECRET_PREFIXES.some((prefix) => token.startsWith(prefix)));
}

/**
 * Whether `value` (normalized) holds a run of `PROPOSAL_LIMITS.copied` code
 * points of `untrusted` that starts where one of its words starts.
 */
function copiedFrom(untrusted: string, value: string): boolean {
  const points = [...normalized(untrusted).trim()];
  const size = PROPOSAL_LIMITS.copied;
  for (let start = 0; start + size <= points.length; start += 1) {
    if (start > 0 && points[start - 1] !== " ") continue;
    if (value.includes(points.slice(start, start + size).join(""))) return true;
  }
  return false;
}

const refuse = (kind: RefusalKind, reason: string): ProposalVerdict => ({ ok: false, kind, reason });

/** The proposal held against its context. The first refusal wins, in a fixed order. */
export function judgeProposal(proposal: PlaybookProposal, context: ProposalContext): ProposalVerdict {
  const unknown = proposal.evidence.filter((label) => !context.evidence.includes(label));
  if (unknown.length > 0) return refuse("label", `These evidence labels are not in the context: ${unknown.join(", ")}.`);
  if (proposal.replaces !== null && !context.live.includes(proposal.replaces)) return refuse("label", `${proposal.replaces} is not one of the live rules in the context.`);
  // A metric's tool is a name the context listed, never free text (#1595 review).
  const tool = proposal.primary_metric?.kind === "tool_failure_rate" ? proposal.primary_metric.tool : null;
  if (tool !== null && !context.tools.includes(tool)) return refuse("label", "The metric's tool is not one of the tools in the context; name one of them, or another metric.");
  const strings = [proposal.title, proposal.text, proposal.reason, ...proposal.path_globs];
  for (const original of strings) {
    const value = normalized(original);
    if (URL_MARKS.some((mark) => value.includes(mark))) return refuse("url", "A playbook may not hold a URL.");
    if (digestHasEmail(original)) return refuse("email", "A playbook may not hold an email address.");
    if (labelsIn(original).length > 0) return refuse("person", "A playbook may not name a person, even by label.");
    if (INSTALLS.some((phrase) => hasPhrase(value, phrase))) return refuse("install", "A playbook may not tell agents to install software.");
    if (value.includes("$(") || SHELL_WORDS.some((phrase) => hasPhrase(value, phrase)) || SHELL_PIPES.some((phrase) => hasPhrase(value, phrase, true))) {
      return refuse("shell", "A playbook may not hold shell that fetches or runs code.");
    }
    if (secretIn(value)) return refuse("secret", "A playbook may not hold credentials.");
    if (context.untrusted.some((untrusted) => copiedFrom(untrusted, value))) {
      return refuse("copied", "A playbook may not copy text a device sent; describe the pattern in your own words.");
    }
  }
  return { ok: true, kind: null, reason: null };
}
