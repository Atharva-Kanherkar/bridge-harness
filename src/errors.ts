import { firstVendorUrl, vendorUrl } from "./providerFailure";
import type { ProviderFailure, ProviderFailureCategory } from "./types";
import { formatReset, type UsageSnapshot } from "./usage";

// Turn a raw provider/adapter error string into something a human can act on.
// The important case: when a provider (Codex/Claude) is out of subscription
// usage, say so — and, when we already know the rate-limit windows, when it
// resets — instead of surfacing a bare stack-tracey "we errored out".

export type ErrorKind =
  | "usage-limit" | "rate-limit" | "auth" | "network" | "generic"
  // A provider's safety system or usage policy blocked the turn.
  | "safety"
  // The harness's own reviewer, hook or policy refused to go on.
  | "denied"
  | "capacity" | "context" | "output" | "model" | "server" | "aborted";

/**
 * How a failure card reads at a glance. A wait is not a fault, and a
 * provider's decision (a safety block, a model the account cannot use) is
 * neither: it draws in the quiet card, not the destructive wash.
 */
export type ErrorTone = "fault" | "wait" | "neutral";

/**
 * Which credential the provider rejected, when its own words say.
 *
 * A subscription sign-in and an API key are different credentials with
 * different repairs, and `/login` fixes exactly one of them. Guessing costs
 * the reader a round trip through the wrong one — which is what happened to a
 * user who had just replaced a Codex subscription with an API key in a
 * terminal and was told, repeatedly, to sign in again.
 */
export type AuthMode = "api-key" | "subscription" | "unknown";

export interface DescribedError {
  kind: ErrorKind;
  title: string;
  message: string;
  /** Present on `auth`: which credential the text blames. */
  authMode?: AuthMode;
  tone: ErrorTone;
  /** Whether sending the same message again is worth offering. */
  retry: boolean;
  /** The provider's own explanation, shown as it was written. */
  explanation?: string;
  /** The provider's own page for this failure, on a vendor host only. */
  learnMoreUrl?: string;
}

/** What core's class (or the wording) says beyond the kind. */
interface FailureHints {
  reason?: string;
  vendor?: string;
  explanation?: string;
  learnMoreUrl?: string;
}

// Deliberately specific phrases — a bare "limit" or "rate" would misfire on
// ordinary prose. These match what OpenAI/Anthropic and their CLIs actually say.
//
// Exhaustion and throttling are two different facts and used to share one
// pattern, so a 429 — which every provider returns for bursts a retry clears —
// produced "you're out of usage on your plan". Exhaustion is checked first:
// a frame that says both ("429: monthly quota exceeded") is exhaustion.
const USAGE_LIMIT = /(usage[\s_-]?limit|\bquota\b|out of (?:usage|credits?|tokens)|insufficient[\s_]?quota|(?:monthly|weekly|daily|plan|usage|spend) limit|usage cap|no (?:remaining|credits)|credit balance is too low)/i;
const RATE_LIMIT = /(rate[\s_-]?limit|too many requests|\b429\b|retry[\s_-]?after|requests per (?:minute|second|hour))/i;
const AUTH = /(unauthorized|\b401\b|\b403\b|forbidden|not (?:logged|signed) in|authentication failed|failed to authenticate|authentication_error|oauth session expired|please run \/login|access token could not be refreshed|token has been revoked|sign in again|invalid api key|api[\s_-]?key|expired (?:token|credentials)|please (?:log|sign) ?in|logged out|re-?authenticate)/i;
const NETWORK = /(econnrefused|econnreset|enotfound|etimedout|timed out|network error|\bdns\b|offline|failed to fetch|fetch failed|can't reach the api server|stream disconnected|unable to connect|error sending request|no response from api|connection (?:refused|reset|closed)|unreachable|socket hang up)/i;
// A spent plan in the wordings that lack "usage limit": Claude's "You've hit
// your session limit" and "5-hour limit", OpenCode's "Insufficient account
// funds". Checked with USAGE_LIMIT, before the throttle.
const SPENT = /(hit your [a-z0-9 -]{0,24}limit|insufficient (?:account )?(?:funds|balance))/i;
// The safety wordings providers actually send. Specific on purpose: a bare
// "flagged" or "policy" is ordinary prose.
const SAFETY_OPENAI_CYBER = /flagged for possible cybersecurity risk/i;
const SAFETY_ANTHROPIC_CYBER = /safeguards flagged this message/i;
const SAFETY_USAGE_POLICY = /(violates? our usage policy|violation of our usage policy|can't help with this[\s\S]*(?:usage policy|anthropic\.com\/legal\/aup))/i;
const SAFETY_CONTENT_FILTER = /(content[\s_]filter|content management policy)/i;
const CAPACITY = /(at capacity|overloaded)/i;
const CAPACITY_HTTP = /\b503\b/;
const CONTEXT = /(prompt is too long|context window|context[\s_]length|maximum context length|input is too long)/i;
const OUTPUT = /(max[\s_]output[\s_]tokens|output token limit|output length)/i;
const MODEL = /(issue with the selected model|does not support this model|is not supported when using|requires explicit opt in|model[\s_]not[\s_]found|may not exist or you may not have access)/i;
const SERVER = /(internal server error|server error|\b(?:500|502|504)\b)/i;
const ABORTED_EXACT = new Set(["aborted", "request was aborted", "api error: request was aborted", "the operation was aborted"]);

// What the text blames, when it names a credential at all.
const API_KEY_AUTH = /(api[\s_-]?key|apikey|_API_KEY|bearer token)/i;
const SUBSCRIPTION_AUTH = /(not (?:logged|signed) in|please (?:log|sign) ?in|logged out|sign in again|subscription|oauth|session (?:has )?expired|re-?authenticate|\/login)/i;

/** The human-readable text of anything thrown across the Tauri boundary. */
export function errorMessage(value: unknown): string {
  const message = envelopeMessage(value);
  if (message) return message;
  return value instanceof Error ? value.message : String(value);
}

// Daemon-host mode wraps every command error in a JSON envelope —
// {"code":1001,"kind":"git","message":"…"} (daemon_host.rs host_error_envelope) —
// which reached cards and toasts verbatim. The `message` field is the human
// text; the envelope around it is not.
function envelopeMessage(value: unknown): string | undefined {
  const candidate = typeof value === "string" ? parseEnvelope(value) : value;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    !Array.isArray(candidate) &&
    typeof (candidate as { message?: unknown }).message === "string"
  ) {
    const message = (candidate as { message: string }).message.trim();
    if (message) return message;
  }
  return undefined;
}

function parseEnvelope(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function classifyErrorKind(raw: string | undefined | null): ErrorKind {
  const text = (raw ?? "").replace(/\u2019/g, "'");
  if (safetyHints(text)) return "safety";
  if (USAGE_LIMIT.test(text) || SPENT.test(text)) return "usage-limit";
  if (CAPACITY.test(text)) return "capacity";
  if (RATE_LIMIT.test(text)) return "rate-limit";
  if (CONTEXT.test(text)) return "context";
  if (OUTPUT.test(text)) return "output";
  if (MODEL.test(text)) return "model";
  if (AUTH.test(text)) return "auth";
  if (NETWORK.test(text)) return "network";
  if (SERVER.test(text)) return "server";
  if (CAPACITY_HTTP.test(text)) return "capacity";
  if (ABORTED_EXACT.has(text.trim().replace(/\.+$/, "").toLowerCase())) return "aborted";
  return "generic";
}

/** Which safety system the wording names, when it is a safety block at all. */
function safetyHints(text: string): FailureHints | undefined {
  if (SAFETY_OPENAI_CYBER.test(text)) return { reason: "cyber", vendor: "openai" };
  if (SAFETY_ANTHROPIC_CYBER.test(text)) return { reason: "cyber", vendor: "anthropic" };
  if (SAFETY_USAGE_POLICY.test(text)) return { reason: "usage_policy", vendor: /(anthropic|claude)/i.test(text) ? "anthropic" : undefined };
  if (SAFETY_CONTENT_FILTER.test(text)) return { reason: "content_filter" };
  return undefined;
}

const KIND_OF_CATEGORY: Record<ProviderFailureCategory, ErrorKind> = {
  safety_block: "safety",
  harness_denial: "denied",
  usage_limit: "usage-limit",
  rate_limit: "rate-limit",
  capacity: "capacity",
  auth: "auth",
  context_full: "context",
  output_limit: "output",
  model_unavailable: "model",
  server_error: "server",
  connection: "network",
  aborted: "aborted",
  unknown: "generic",
};

const TONE_OF_KIND: Record<ErrorKind, ErrorTone> = {
  "usage-limit": "wait",
  "rate-limit": "wait",
  capacity: "wait",
  safety: "neutral",
  denied: "neutral",
  context: "neutral",
  output: "neutral",
  model: "neutral",
  aborted: "neutral",
  auth: "fault",
  network: "fault",
  server: "fault",
  generic: "fault",
};

/** Whether a kind is a wait rather than a fault — the two that draw in warning tone. */
export function isThrottleKind(kind: ErrorKind): boolean {
  return kind === "usage-limit" || kind === "rate-limit";
}

/** Which credential an auth failure blames, from the provider's own words. */
export function authModeFromText(raw: string | undefined | null): AuthMode {
  const text = raw ?? "";
  // A key named explicitly wins: "invalid api key" is unambiguous, while
  // "unauthorized" beside it is just the HTTP status carrying it.
  if (API_KEY_AUTH.test(text)) return "api-key";
  if (SUBSCRIPTION_AUTH.test(text)) return "subscription";
  return "unknown";
}

/** Best-effort provider name from the error text, when the caller didn't supply one. */
export function providerFromText(raw: string | undefined | null): string | undefined {
  const text = raw ?? "";
  // Runtimes first: an OpenCode frame relaying an OpenAI 429 names both, and
  // the runtime is the one the reader switched to.
  // Cursor is deliberately absent: "cursor" is an ordinary word in editor
  // errors, and a sniff is only worth having when it cannot be wrong for free.
  if (/opencode/i.test(text)) return "OpenCode";
  if (/(claude|anthropic)/i.test(text)) return "Claude";
  if (/(codex|openai|\bgpt\b)/i.test(text)) return "Codex";
  return undefined;
}

const VENDOR_LABELS: Record<string, string> = { openai: "OpenAI", anthropic: "Anthropic", google: "Google" };

/** "OpenAI" for core's `openai`; an unknown vendor id is not shown. */
function vendorLabel(vendor: string | undefined): string | undefined {
  return vendor ? VENDOR_LABELS[vendor.toLowerCase()] : undefined;
}

/** The model vendor a runtime label speaks to on its own account, if it has one. */
function vendorOf(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  if (/codex/i.test(provider)) return "OpenAI";
  if (/claude/i.test(provider)) return "Anthropic";
  // OpenCode and Cursor front whatever account the user configured; they have
  // no vendor of their own, so an upstream name in the text is never redundant.
  return undefined;
}

/**
 * A model vendor named inside the text — which, under a bring-your-own-key
 * runtime, is whose quota actually ran out.
 *
 * OpenCode relaying `openai: 429` is not evidence about an OpenCode plan, and
 * saying so sent a user looking for a subscription they never bought.
 */
export function upstreamFromText(raw: string | undefined | null): string | undefined {
  const text = raw ?? "";
  if (/(openai|\bgpt-|o[34]-mini)/i.test(text)) return "OpenAI";
  if (/anthropic/i.test(text)) return "Anthropic";
  if (/(google|gemini|vertex)/i.test(text)) return "Google";
  return undefined;
}

/** Whose account the limit belongs to, said only as far as the evidence goes. */
function accountPhrase(provider: string | undefined, text: string): string {
  const upstream = upstreamFromText(text);
  if (upstream && upstream !== vendorOf(provider)) return `the upstream ${upstream} account it calls`;
  return "this account";
}

/** "The Weekly window resets in 2d 3h." for the most-constrained window we know about. */
export function usageResetHint(snapshot: UsageSnapshot | null | undefined): string | undefined {
  if (!snapshot || !snapshot.windows.length) return undefined;
  const byPressure = [...snapshot.windows].sort((a, b) => b.usedPercent - a.usedPercent);
  for (const window of byPressure) {
    const reset = formatReset(window.resetsInSeconds);
    if (reset) return `The ${window.label} window ${reset}.`;
  }
  return undefined;
}

/**
 * The evidence that a throttle is only a throttle: the account's own meter,
 * cited when it shows room left. Silent when the meter is missing or full,
 * because "you still have usage" is a claim and this is the only thing that
 * backs it.
 */
export function usageHeadroomHint(snapshot: UsageSnapshot | null | undefined): string | undefined {
  if (!snapshot || !snapshot.windows.length) return undefined;
  const pressed = [...snapshot.windows].sort((a, b) => b.usedPercent - a.usedPercent)[0];
  if (pressed.usedPercent >= 95) return undefined;
  return `Its ${pressed.label} window is ${Math.round(pressed.usedPercent)}% used, so there is usage left.`;
}

/** Whether the message for this error cites the account's limits. */
export function citesAccountLimits(raw: string | undefined | null): boolean {
  return ["usage-limit", "rate-limit"].includes(classifyErrorKind((raw ?? "").trim()));
}

export interface DescribeOptions {
  /** Human provider label, e.g. "Claude". Falls back to sniffing the text. */
  provider?: string;
  /** Latest rate-limit snapshot for that provider, for a reset countdown. */
  snapshot?: UsageSnapshot | null;
}

export function describeError(raw: string | undefined | null, options: DescribeOptions = {}): DescribedError {
  const text = (raw ?? "").trim();
  const kind = classifyErrorKind(text);
  return describeAs(kind, text, options, kind === "safety" ? { ...safetyHints(text.replace(/\u2019/g, "'")), learnMoreUrl: firstVendorUrl(text) } : {});
}

/**
 * A failure as core classified it. The class decides the card; the wording
 * only fills in what the class leaves open (which account, which credential).
 */
export function describeFailure(failure: ProviderFailure, raw: string | undefined | null, options: DescribeOptions = {}): DescribedError {
  const text = (raw ?? "").trim();
  const kind = KIND_OF_CATEGORY[failure.category] ?? "generic";
  return describeAs(kind, text, options, {
    reason: failure.reason ?? undefined,
    vendor: failure.vendor ?? undefined,
    explanation: failure.explanation ?? undefined,
    learnMoreUrl: vendorUrl(failure.learnMoreUrl),
  });
}

function describeAs(kind: ErrorKind, text: string, options: DescribeOptions, hints: FailureHints): DescribedError {
  const described: DescribedError = { ...describeKind(kind, text, options, hints), tone: "fault", retry: true };
  described.tone = TONE_OF_KIND[described.kind];
  described.retry = described.kind !== "safety";
  const link = described.kind === "safety" ? vendorUrl(hints.learnMoreUrl) : undefined;
  if (link) described.learnMoreUrl = link;
  const explanation = link ? withoutLinkSentences(hints.explanation) : hints.explanation?.trim();
  if (explanation && explanation !== text) described.explanation = explanation;
  return described;
}

/**
 * The provider's explanation without the sentences that only carry a link:
 * the card already has "Learn more", and a raw URL in prose reads as noise.
 * Sentences are cut whole; nothing inside one is rewritten.
 */
function withoutLinkSentences(explanation: string | undefined): string | undefined {
  const sentences = (explanation ?? "").trim().split(/(?<=[.!?])\s+|\r?\n+/);
  const kept = sentences.filter(sentence => !/https?:\/\//i.test(sentence)).join(" ").trim();
  return kept || undefined;
}

type KindCopy = Pick<DescribedError, "kind" | "title" | "message" | "authMode">;

function describeKind(kind: ErrorKind, text: string, options: DescribeOptions, hints: FailureHints): KindCopy {
  const provider = options.provider?.trim() || providerFromText(text);

  const source = provider ?? "The provider";

  if (kind === "safety") return safetyCopy(source, provider, hints);
  if (kind === "denied") return deniedCopy(source, provider, hints);

  if (kind === "capacity") {
    return {
      kind,
      title: provider ? `${provider} is at capacity` : "The provider is at capacity",
      message: `${source} has no capacity for this model right now. That is the provider's load, not your usage. Retry in a moment, or switch to another model.`,
    };
  }

  if (kind === "context") {
    return {
      kind,
      title: "This chat is too long for the model",
      message: "The conversation no longer fits the model's context window. Compact the chat or start a new one, then send the message again.",
    };
  }

  if (kind === "output") {
    return {
      kind,
      title: "The reply hit its output limit",
      message: "The model ran out of room for its answer. Ask it to continue, or split the task into smaller steps.",
    };
  }

  if (kind === "model") {
    const said = plainSentence(text);
    return {
      kind,
      title: provider ? `${provider} can't use this model` : "Model unavailable",
      message: [said, "Pick another model, then send the message again."].filter(Boolean).join(" "),
    };
  }

  if (kind === "server") {
    return {
      kind,
      title: provider ? `${provider} had a server error` : "Provider server error",
      message: `${source}'s API failed on its side. Retry in a moment.`,
    };
  }

  if (kind === "aborted") {
    return {
      kind,
      title: "Turn stopped",
      message: `${source} stopped this turn before it finished. Send the message again to continue.`,
    };
  }

  if (kind === "auth" && hints.reason) {
    const special = accountCopy(source, provider, hints.reason);
    if (special) return special;
  }

  if (kind === "usage-limit") {
    const message = [
      `${source} reports that ${accountPhrase(provider, text)} has reached its usage limit.`,
      usageResetHint(options.snapshot),
      "Switch to another model or provider to keep working, or wait for the limit to reset.",
    ]
      .filter(Boolean)
      .join(" ");
    return { kind, title: provider ? `${provider} usage limit reached` : "Usage limit reached", message };
  }

  if (kind === "rate-limit") {
    // A throttle says the requests were too close together. It says nothing
    // about the plan behind them, and the reader is about to decide whether to
    // go buy more usage — so the difference is stated, not implied.
    const message = [
      `${source} is throttling requests for ${accountPhrase(provider, text)}: too many in a short window.`,
      "That is a rate limit, not evidence that the plan's usage is spent.",
      usageHeadroomHint(options.snapshot),
      "Wait a moment and retry, or switch to another model or provider.",
    ]
      .filter(Boolean)
      .join(" ");
    return { kind, title: provider ? `${provider} is rate limiting` : "Rate limited", message };
  }

  if (kind === "auth") {
    const authMode = authModeFromText(text);
    if (authMode === "api-key") {
      return {
        kind,
        authMode,
        title: provider ? `${provider} rejected its API key` : "API key rejected",
        message: `${source} rejected the API key it is configured with. Check that the key is valid and can reach this model, then retry. A subscription sign-in uses a different credential and does not repair this key.`,
      };
    }
    if (authMode === "subscription") {
      return {
        kind,
        authMode,
        title: provider ? `Sign in to ${provider}` : "Authentication needed",
        message: `${source} needs you to sign in again. Run its /login command, then retry.`,
      };
    }
    return {
      kind,
      authMode,
      title: provider ? `${provider} rejected the credentials` : "Authentication needed",
      message: `${source} rejected the credentials for this session without saying which. If it signs in with a subscription, sign in again; if it uses an API key, check the key is still set and valid. Then retry.`,
    };
  }

  if (kind === "network") {
    return {
      kind,
      title: "Connection problem",
      message: "Couldn't reach the provider. Check your network connection and try again.",
    };
  }

  return { kind: "generic", title: "Something went wrong", message: friendlyError(text) };
}

const SAFETY_TITLES: Record<string, (who: string) => string> = {
  cyber: who => `Flagged by ${who}'s cyber safeguards`,
  bio: who => `Flagged by ${who}'s biosecurity safeguards`,
  misalignment: who => `Stopped by ${who}'s safety review`,
  usage_policy: who => `Declined under ${who}'s usage policy`,
  content_filter: who => `Blocked by ${who}'s content filter`,
};

const SAFETY_GROUNDS: Record<string, string> = {
  cyber: " as possible cybersecurity risk",
  bio: " as possible biological risk",
  usage_policy: " under its usage policy",
  content_filter: " with its content filter",
};

/**
 * A provider's safety decision, said as the provider's and not as Bridge's or
 * the user's fault. Bridge does not retry or reroute it; the copy says so,
 * and points at the provider's own way through when there is one.
 */
function safetyCopy(source: string, provider: string | undefined, hints: FailureHints): KindCopy {
  const who = vendorLabel(hints.vendor) ?? vendorOf(provider) ?? "the provider";
  const reason = hints.reason ?? "";
  const title = (SAFETY_TITLES[reason] ?? (name => `Flagged by ${name}'s safety system`))(who);
  const legitimate = reason === "cyber"
    ? `If this is legitimate security work, edit the message to add context${vendorUrl(hints.learnMoreUrl) ? ", or apply for verified access through the provider's program" : ""}.`
    : "If this was a misreading, edit the message to add context.";
  return {
    kind: "safety",
    title,
    message: `${source} stopped this turn because ${who}'s safety system flagged the request${SAFETY_GROUNDS[reason] ?? ""}. Bridge did not send it again. ${legitimate}`,
  };
}

function deniedCopy(source: string, provider: string | undefined, hints: FailureHints): KindCopy {
  if (hints.reason === "inference_hook") {
    return {
      kind: "denied",
      title: "Blocked by a workspace hook",
      message: "A hook configured for this workspace refused the request before it reached the model. Change the hook or edit the message, then retry.",
    };
  }
  if (hints.reason === "too_many_denials") {
    return {
      kind: "denied",
      title: `${provider ?? "The agent"} stopped after repeated denials`,
      message: `${source}'s own approval reviewer denied too many actions in a row, so it ended the turn. Review what it tried above, then retry or edit the message.`,
    };
  }
  return {
    kind: "denied",
    title: `${provider ?? "The agent"} refused to continue`,
    message: `${source}'s own policy refused to continue this turn. Retry or edit the message.`,
  };
}

/** Account states a new sign-in does not repair. */
function accountCopy(source: string, provider: string | undefined, reason: string): KindCopy | undefined {
  if (reason === "account_on_hold") {
    return { kind: "auth", title: provider ? `${provider} account is on hold` : "Account on hold", message: `${source} reports that this account is on hold. Check the account with the provider; signing in again will not lift it.` };
  }
  if (reason === "verification_required") {
    return { kind: "auth", title: provider ? `${provider} needs account verification` : "Account verification needed", message: `${source} needs this account verified before it answers. Finish verification with the provider, then retry.` };
  }
  if (reason === "oauth_org_not_allowed") {
    return { kind: "auth", title: "This organization can't use it", message: `${source} signed in, but the organization on this account is not allowed to use it. Sign in with another account or ask the organization's admin.` };
  }
  return undefined;
}

// --- what a person reads ------------------------------------------------------

/** What a person reads when nothing better can be said. */
export const GENERIC_FAILURE = "Something went wrong. Try again.";

/** Longest message shown as is; anything longer is cut to its first sentence. */
const MAX_FRIENDLY_CHARS = 160;

// Faults with a known, plain explanation. Checked before the text is shown at
// all, because their raw form is a code (`EACCES`, `SQLITE_BUSY`) nobody reads.
const KNOWN_FAULTS: Array<[RegExp, string]> = [
  [/(permission denied|\beacces\b|\beperm\b|operation not permitted)/i, "Bridge doesn't have permission to do that. Check the folder's permissions and try again."],
  [/(no space left|\benospc\b|disk (?:is )?full)/i, "The disk is full. Free up some space and try again."],
  [/(database is locked|sqlite_busy|database table is locked)/i, "Bridge is busy saving something else. Try again in a moment."],
  [/(no such file or directory|\benoent\b|os error 2\b)/i, "A file or folder Bridge needed is missing."],
  [/(panicked at|called `(?:result|option)::unwrap|stack backtrace|traceback \(most recent call last\))/i, GENERIC_FAILURE],
];

// Category prefixes the runtime puts in front of the real sentence
// (`BridgeError`'s Display, Git's own `fatal:` and `remote:`, a JavaScript error's name).
const NOISE_PREFIX = /^(?:(?:uncaught\s+)?(?:\w*error|error|fatal|warning|remote|git|gh|database|i\/o|io|adapter|pty|credential policy|invalid|exception|rpc)\s*(?:\[[^\]]*\])?\s*:\s*)+/i;

// What marks text as written for a developer: code, structures, paths with
// line numbers, hex, identifiers in SCREAMING_CASE, call syntax.
const TECHNICAL = /([{}[\]<>]|::|=>|```|\$\{|\b0x[0-9a-f]+\b|\bat\s+\S+:\d+|\.(?:rs|ts|tsx|js|mjs|py|go):\d+|\b\w+\(\)|\b(?:undefined|null|NaN|serde|deserializ\w*|unwrap|errno|stderr|stdout|exit (?:code|status)|status code)\b|\bline \d+ column \d+\b)/i;

// SCREAMING_CASE identifiers (`SQLITE_BUSY`, `ERR_INVALID_ARG`), checked case
// by case so a file named `scheduled_tasks.json` is still a word.
const IDENTIFIER = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

/** An absolute path as its last part, so a message names the file, not the disk. */
function shortenPaths(text: string): string {
  return text.replace(/(?:~|\/(?:Users|home|private|var|tmp|opt|Applications|Library|Volumes))(?:\/[^\s'"`:,;()]+)+/g, (path) => {
    const parts = path.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? path;
  });
}

function sentenceCase(text: string): string {
  const trimmed = text.trim().replace(/[\s:;,-]+$/, "");
  if (!trimmed) return trimmed;
  // "src/App.tsx is not a file" keeps its file name as written.
  const first = trimmed.split(/\s/, 1)[0];
  // So do "macOS", "gh" and the other names that are lowercase on purpose.
  const keep = /[/._]\w/.test(first) || /^[a-z]+[A-Z]/.test(first) || /^(?:gh|git|npm|bun|bunx|node|cargo|bridged|pnpm|yarn)$/.test(first);
  const capital = keep ? trimmed : trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

/** The first sentence, when the whole is too long to read at a glance. */
function firstSentence(text: string): string {
  const match = text.match(/^.+?[.!?](?=\s|$)/);
  return match ? match[0] : text;
}

/**
 * Bridge's own daemon cannot be reached right now. The desktop host answers a call made
 * during a reconnect with "...is not reachable; still reconnecting", and a call cut by a
 * dropped link with "...connection was lost; reconnecting". One definition, shared by the
 * error mapper and the connection banner.
 */
const DAEMON_UNREACHABLE = /(bridge daemon (?:connection was lost|is unreachable|is not reachable)|still reconnecting|broken pipe|daemon (?:is )?not running)/i;
export function isDaemonUnreachable(error: unknown): boolean {
  return DAEMON_UNREACHABLE.test(errorMessage(error ?? ""));
}

/**
 * Narrow: only the desktop host's two link-down replies (`daemon_host.rs`), found anywhere in
 * the text so an error envelope around them still counts. The connection banner uses this;
 * `friendlyError` keeps the broader pattern above, which is right for wording but too loose
 * to raise a banner ("broken pipe" or "daemon is not running" can come from anywhere).
 */
const DAEMON_LINK_DOWN = /bridge daemon (?:is not reachable; still reconnecting|connection was lost; reconnecting)/i;
export function isDaemonLinkDown(error: unknown): boolean {
  return DAEMON_LINK_DOWN.test(errorMessage(error ?? ""));
}

/**
 * The one short, plain sentence a person reads when something failed.
 *
 * Raw error text — a Rust error's Display, a JSON envelope, a provider's HTTP
 * body, a parser's position report — reached toasts, cards and banners
 * verbatim, and read like a crash log. This keeps what a person can act on and
 * drops the rest: known faults get a plain explanation, prefixes and paths
 * come off, and anything that still reads like code becomes `fallback`.
 *
 * `fallback` should say what failed ("Couldn't save the note."), so the reader
 * still learns something when the detail is unusable.
 */
export function friendlyError(value: unknown, fallback: string = GENERIC_FAILURE): string {
  const raw = errorMessage(value ?? "").trim();
  if (!raw) return fallback;
  const availability = agentAvailabilitySentence(raw);
  if (availability) return availability;

  // Bridge's own daemon, before the network check: "unreachable" is both.
  if (isDaemonUnreachable(raw)) {
    return "Bridge's background service isn't responding. Try again in a moment.";
  }
  for (const [pattern, message] of KNOWN_FAULTS) {
    if (pattern.test(raw)) return message === GENERIC_FAILURE ? fallback : message;
  }
  const kind = classifyErrorKind(raw);
  // GitHub is not a model provider: its sign-in and its throttle have their own repairs.
  if (/(github|\bgh\b)/i.test(raw)) {
    if (kind === "auth") return "GitHub needs you to sign in again. Run gh auth login in a terminal, then try again.";
    if (kind === "rate-limit" || kind === "usage-limit") return "GitHub is rate limiting requests. Try again in a few minutes.";
  }
  const plain = plainSentence(raw);
  if (kind === "generic") return plain ?? fallback;
  // A sentence the backend already wrote for people ("OpenCode Go rejected the
  // saved sign-in. Run opencode auth login…") says more than a canned one; a
  // status code or an error name does not.
  // Bridge Cloud's sentence stands even with a status code: no model provider
  // is involved.
  if (plain && (!CODED.test(raw) || /\bBridge Cloud\b/.test(raw))) return plain;
  if (kind === "network") return "Couldn't connect. Check your network connection and try again.";
  return describeError(raw).message;
}

// Why a coding agent cannot start or is not ready, as its adapter writes it
// (the sentences in testing/fixtures/agent-availability/reasons.json). Each is
// already written for people, and the path or version in it is the repair:
// which node to replace, which Codex to upgrade. So it is shown whole, path
// included. Whether signing in can help is the descriptor's `unavailableKind`
// (src/agentAvailability.ts), never this list. Each pattern is anchored to
// Codex, OpenCode or Claude Code, so another agent's reason (Cursor, Grok)
// never reads as one of these.
const AGENT_AVAILABILITY: RegExp[] = [
  /^(?:Codex|OpenCode) binary is not installed$/,
  /^Bridge found (?:Codex|OpenCode) at \/.+ but could not read its version\.$/,
  /^(Codex|OpenCode) \S.* is incompatible with Bridge\. Upgrade to \1 \d+\.\d+\.\d+ or newer\.$/,
  /^Claude Code needs Node\.js \d+ or newer\. (?:No node was found on PATH|Bridge could not read the version of the node at \/.+|The node at \/.+ is \S.*)\.$/,
  /^Claude Agent SDK sidecar not found \(set BRIDGE_CLAUDE_SIDECAR or ship sidecar\/claude-agent\/index\.mjs next to the app\)$/,
  /^Configured OpenCode executable is missing or not executable: \/.+$/,
  /^OpenCode has no connected provider models selected$/,
  /^OpenCode has not finished starting$/,
];

/**
 * An agent availability sentence in `raw`, unchanged, when it is one, alone
 * or after the "<Agent> isn't available: " lead the composer puts on it.
 */
export function agentAvailabilitySentence(raw: string): string | undefined {
  const text = raw.trim().replace(NOISE_PREFIX, "");
  if (text.includes("\n")) return undefined;
  const sentence = text.replace(/^[A-Z][\w .-]{0,40} isn't available: /, "");
  return AGENT_AVAILABILITY.some((pattern) => pattern.test(sentence)) ? text : undefined;
}

/** "<Harness> isn't available", with the adapter's reason when it reads as a sentence. */
export function unavailableHarnessText(adapter: { label: string; unavailableReason?: string | null }): string {
  const reason = friendlyError(adapter.unavailableReason, "");
  return reason ? `${adapter.label} isn't available: ${reason}` : `${adapter.label} isn't available.`;
}

// What marks text as a machine's report rather than a sentence for people:
// an HTTP status, an errno name, an OS error number, a URL.
const CODED = /(\b[1-5]\d{2}\b|\bE[A-Z]{3,}\b|\berrno\b|\bos error\b|https?:\/\/)/;

/** The raw text as one plain sentence, or undefined when it reads like code. */
// Git prints its progress to stderr ahead of the reason it stopped.
const GIT_PROGRESS = /^(?:git(?: error)?\s*:\s*)?Cloning into .*\.\.\.$/i;

const AGENT_STOPPED = /^(?:Claude Code|Codex|OpenCode) stopped$/;

function plainSentence(raw: string): string | undefined {
  const line = raw.split(/\r?\n/).map((part) => part.trim()).find((part) => part && !GIT_PROGRESS.test(part)) ?? "";
  let text = shortenPaths(line)
    .replace(NOISE_PREFIX, "")
    .replace(/\s*\((?:os error|code|errno)[^)]*\)/gi, "")
    .trim();
  // "Could not open the repository: failed to resolve path: …" — the outer
  // clause says what failed in the reader's terms; the inner ones say how.
  // Whole sentences before the colon are kept as they are.
  const colon = text.search(/:\s/);
  if (colon > 0) {
    const head = text.slice(0, colon);
    // "Claude Code stopped: …" is the exception: the outer clause alone leaves nothing to act on.
    if (AGENT_STOPPED.test(head)) {
      const why = plainSentence(text.slice(colon + 1));
      return why ? `${head}. ${why}` : `${head}.`;
    }
    const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
    if (stop > 0) text = head.slice(0, stop + 1);
    else if (head.split(/\s+/).length >= 3) text = head;
  }
  if (text.length > MAX_FRIENDLY_CHARS) text = firstSentence(text);
  // One bare word ("refused", "offline") tells a person nothing they can act on.
  if (text.split(/\s+/).length < 2) return undefined;
  if (!text || text.length > MAX_FRIENDLY_CHARS || TECHNICAL.test(text) || IDENTIFIER.test(text) || !/[a-z]{3}/i.test(text)) return undefined;
  return sentenceCase(text);
}
