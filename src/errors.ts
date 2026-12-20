import { firstVendorUrl, vendorUrl } from "./providerFailure";
import type { ProviderFailure, ProviderFailureCategory } from "./types";
import { formatReset, type UsageSnapshot } from "./usage";

export type ErrorKind =
  | "usage-limit" | "rate-limit" | "auth" | "network" | "generic"
  | "safety"
  | "denied"
  | "capacity" | "context" | "output" | "model" | "server" | "aborted";

export type ErrorTone = "fault" | "wait" | "neutral";

export type AuthMode = "api-key" | "subscription" | "unknown";

export interface DescribedError {
  kind: ErrorKind;
  title: string;
  message: string;
  authMode?: AuthMode;
  tone: ErrorTone;
  retry: boolean;
  explanation?: string;
  learnMoreUrl?: string;
}

interface FailureHints {
  reason?: string;
  vendor?: string;
  explanation?: string;
  learnMoreUrl?: string;
}

const USAGE_LIMIT = /(usage[\s_-]?limit|\bquota\b|out of (?:usage|credits?|tokens)|insufficient[\s_]?quota|(?:monthly|weekly|daily|plan|usage|spend) limit|usage cap|no (?:remaining|credits)|credit balance is too low)/i;
const RATE_LIMIT = /(rate[\s_-]?limit|too many requests|\b429\b|retry[\s_-]?after|requests per (?:minute|second|hour))/i;
const AUTH = /(unauthorized|\b401\b|\b403\b|forbidden|not (?:logged|signed) in|authentication failed|failed to authenticate|authentication_error|oauth session expired|please run \/login|access token could not be refreshed|token has been revoked|sign in again|invalid api key|api[\s_-]?key|expired (?:token|credentials)|please (?:log|sign) ?in|logged out|re-?authenticate)/i;
const NETWORK = /(econnrefused|econnreset|enotfound|etimedout|timed out|network error|\bdns\b|offline|failed to fetch|fetch failed|can't reach the api server|stream disconnected|unable to connect|error sending request|no response from api|connection (?:refused|reset|closed)|unreachable|socket hang up)/i;
const SPENT = /(hit your [a-z0-9 -]{0,24}limit|insufficient (?:account )?(?:funds|balance))/i;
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

const API_KEY_AUTH = /(api[\s_-]?key|apikey|_API_KEY|bearer token)/i;
const SUBSCRIPTION_AUTH = /(not (?:logged|signed) in|please (?:log|sign) ?in|logged out|sign in again|subscription|oauth|session (?:has )?expired|re-?authenticate|\/login)/i;

export function errorMessage(value: unknown): string {
  const message = envelopeMessage(value);
  if (message) return message;
  return value instanceof Error ? value.message : String(value);
}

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

export function isThrottleKind(kind: ErrorKind): boolean {
  return kind === "usage-limit" || kind === "rate-limit";
}

export function authModeFromText(raw: string | undefined | null): AuthMode {
  const text = raw ?? "";
  if (API_KEY_AUTH.test(text)) return "api-key";
  if (SUBSCRIPTION_AUTH.test(text)) return "subscription";
  return "unknown";
}

export function providerFromText(raw: string | undefined | null): string | undefined {
  const text = raw ?? "";
  if (/opencode/i.test(text)) return "OpenCode";
  if (/(claude|anthropic)/i.test(text)) return "Claude";
  if (/(codex|openai|\bgpt\b)/i.test(text)) return "Codex";
  return undefined;
}

const VENDOR_LABELS: Record<string, string> = { openai: "OpenAI", anthropic: "Anthropic", google: "Google" };

function vendorLabel(vendor: string | undefined): string | undefined {
  return vendor ? VENDOR_LABELS[vendor.toLowerCase()] : undefined;
}

function vendorOf(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  if (/codex/i.test(provider)) return "OpenAI";
  if (/claude/i.test(provider)) return "Anthropic";
  return undefined;
}

export function upstreamFromText(raw: string | undefined | null): string | undefined {
  const text = raw ?? "";
  if (/(openai|\bgpt-|o[34]-mini)/i.test(text)) return "OpenAI";
  if (/anthropic/i.test(text)) return "Anthropic";
  if (/(google|gemini|vertex)/i.test(text)) return "Google";
  return undefined;
}

function accountPhrase(provider: string | undefined, text: string): string {
  const upstream = upstreamFromText(text);
  if (upstream && upstream !== vendorOf(provider)) return `the upstream ${upstream} account it calls`;
  return "this account";
}

export function usageResetHint(snapshot: UsageSnapshot | null | undefined): string | undefined {
  if (!snapshot || !snapshot.windows.length) return undefined;
  const byPressure = [...snapshot.windows].sort((a, b) => b.usedPercent - a.usedPercent);
  for (const window of byPressure) {
    const reset = formatReset(window.resetsInSeconds);
    if (reset) return `The ${window.label} window ${reset}.`;
  }
  return undefined;
}

export function usageHeadroomHint(snapshot: UsageSnapshot | null | undefined): string | undefined {
  if (!snapshot || !snapshot.windows.length) return undefined;
  const pressed = [...snapshot.windows].sort((a, b) => b.usedPercent - a.usedPercent)[0];
  if (pressed.usedPercent >= 95) return undefined;
  return `Its ${pressed.label} window is ${Math.round(pressed.usedPercent)}% used, so there is usage left.`;
}

export interface DescribeOptions {
  provider?: string;
  snapshot?: UsageSnapshot | null;
}

export function describeError(raw: string | undefined | null, options: DescribeOptions = {}): DescribedError {
  const text = (raw ?? "").trim();
  const kind = classifyErrorKind(text);
  return describeAs(kind, text, options, kind === "safety" ? { ...safetyHints(text.replace(/\u2019/g, "'")), learnMoreUrl: firstVendorUrl(text) } : {});
}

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

export const GENERIC_FAILURE = "Something went wrong. Try again.";

const MAX_FRIENDLY_CHARS = 160;

const KNOWN_FAULTS: Array<[RegExp, string]> = [
  [/(permission denied|\beacces\b|\beperm\b|operation not permitted)/i, "Bridge doesn't have permission to do that. Check the folder's permissions and try again."],
  [/(no space left|\benospc\b|disk (?:is )?full)/i, "The disk is full. Free up some space and try again."],
  [/(database is locked|sqlite_busy|database table is locked)/i, "Bridge is busy saving something else. Try again in a moment."],
  [/(no such file or directory|\benoent\b|os error 2\b)/i, "A file or folder Bridge needed is missing."],
  [/(panicked at|called `(?:result|option)::unwrap|stack backtrace|traceback \(most recent call last\))/i, GENERIC_FAILURE],
];

const NOISE_PREFIX = /^(?:(?:uncaught\s+)?(?:\w*error|error|fatal|warning|git|gh|database|i\/o|io|adapter|pty|credential policy|invalid|exception|rpc)\s*(?:\[[^\]]*\])?\s*:\s*)+/i;

const TECHNICAL = /([{}[\]<>]|::|=>|```|\$\{|\b0x[0-9a-f]+\b|\bat\s+\S+:\d+|\.(?:rs|ts|tsx|js|mjs|py|go):\d+|\b\w+\(\)|\b(?:undefined|null|NaN|serde|deserializ\w*|unwrap|errno|stderr|stdout|exit (?:code|status)|status code)\b|\bline \d+ column \d+\b)/i;

const IDENTIFIER = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

function shortenPaths(text: string): string {
  return text.replace(/(?:~|\/(?:Users|home|private|var|tmp|opt|Applications|Library|Volumes))(?:\/[^\s'"`:,;()]+)+/g, (path) => {
    const parts = path.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? path;
  });
}

function sentenceCase(text: string): string {
  const trimmed = text.trim().replace(/[\s:;,-]+$/, "");
  if (!trimmed) return trimmed;
  const first = trimmed.split(/\s/, 1)[0];
  const keep = /[/._]\w/.test(first) || /^[a-z]+[A-Z]/.test(first) || /^(?:gh|git|npm|bun|bunx|node|cargo|bridged|pnpm|yarn)$/.test(first);
  const capital = keep ? trimmed : trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

function firstSentence(text: string): string {
  const match = text.match(/^.+?[.!?](?=\s|$)/);
  return match ? match[0] : text;
}

const DAEMON_UNREACHABLE = /(bridge daemon (?:connection was lost|is unreachable|is not reachable)|still reconnecting|broken pipe|daemon (?:is )?not running)/i;
export function isDaemonUnreachable(error: unknown): boolean {
  return DAEMON_UNREACHABLE.test(errorMessage(error ?? ""));
}

const DAEMON_LINK_DOWN = /bridge daemon (?:is not reachable; still reconnecting|connection was lost; reconnecting)/i;
export function isDaemonLinkDown(error: unknown): boolean {
  return DAEMON_LINK_DOWN.test(errorMessage(error ?? ""));
}

export function friendlyError(value: unknown, fallback: string = GENERIC_FAILURE): string {
  const raw = errorMessage(value ?? "").trim();
  if (!raw) return fallback;
  const availability = agentAvailabilitySentence(raw);
  if (availability) return availability;

  if (isDaemonUnreachable(raw)) {
    return "Bridge's background service isn't responding. Try again in a moment.";
  }
  for (const [pattern, message] of KNOWN_FAULTS) {
    if (pattern.test(raw)) return message === GENERIC_FAILURE ? fallback : message;
  }
  const kind = classifyErrorKind(raw);
  if (/(github|\bgh\b)/i.test(raw)) {
    if (kind === "auth") return "GitHub needs you to sign in again. Run gh auth login in a terminal, then try again.";
    if (kind === "rate-limit" || kind === "usage-limit") return "GitHub is rate limiting requests. Try again in a few minutes.";
  }
  const plain = plainSentence(raw);
  if (kind === "generic") return plain ?? fallback;
  if (plain && !CODED.test(raw)) return plain;
  if (kind === "network") return "Couldn't connect. Check your network connection and try again.";
  return describeError(raw).message;
}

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

export function agentAvailabilitySentence(raw: string): string | undefined {
  const text = raw.trim().replace(NOISE_PREFIX, "");
  if (text.includes("\n")) return undefined;
  const sentence = text.replace(/^[A-Z][\w .-]{0,40} isn't available: /, "");
  return AGENT_AVAILABILITY.some((pattern) => pattern.test(sentence)) ? text : undefined;
}

export function unavailableHarnessText(adapter: { label: string; unavailableReason?: string | null }): string {
  const reason = friendlyError(adapter.unavailableReason, "");
  return reason ? `${adapter.label} isn't available: ${reason}` : `${adapter.label} isn't available.`;
}

const CODED = /(\b[1-5]\d{2}\b|\bE[A-Z]{3,}\b|\berrno\b|\bos error\b|https?:\/\/)/;

function plainSentence(raw: string): string | undefined {
  const line = raw.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  let text = shortenPaths(line)
    .replace(NOISE_PREFIX, "")
    .replace(/\s*\((?:os error|code|errno)[^)]*\)/gi, "")
    .trim();
  const colon = text.search(/:\s/);
  if (colon > 0) {
    const head = text.slice(0, colon);
    const stop = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
    if (stop > 0) text = head.slice(0, stop + 1);
    else if (head.split(/\s+/).length >= 3) text = head;
  }
  if (text.length > MAX_FRIENDLY_CHARS) text = firstSentence(text);
  if (text.split(/\s+/).length < 2) return undefined;
  if (!text || text.length > MAX_FRIENDLY_CHARS || TECHNICAL.test(text) || IDENTIFIER.test(text) || !/[a-z]{3}/i.test(text)) return undefined;
  return sentenceCase(text);
}
