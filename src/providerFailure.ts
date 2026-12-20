import type { ConversationItem } from "./conversation";
import type { ProviderFailure, ProviderFailureCategory } from "./types";

const CATEGORIES: readonly ProviderFailureCategory[] = [
  "safety_block", "harness_denial", "usage_limit", "rate_limit", "capacity", "auth",
  "context_full", "output_limit", "model_unavailable", "server_error", "connection",
  "aborted", "unknown",
];

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readProviderFailure(data: Record<string, unknown> | undefined): ProviderFailure | null {
  const raw = record(data?.failure) ?? record(record(data?.data)?.failure);
  if (!raw) return null;
  const category = raw.category;
  if (typeof category !== "string" || !(CATEGORIES as readonly string[]).includes(category)) return null;
  if (typeof raw.retryable !== "boolean") return null;
  const source = raw.source === "typed" || raw.source === "text" ? raw.source : "text";
  return {
    category: category as ProviderFailureCategory,
    retryable: raw.retryable,
    source,
    reason: text(raw.reason),
    code: text(raw.code),
    vendor: text(raw.vendor),
    explanation: text(raw.explanation),
    learnMoreUrl: category === "safety_block" ? vendorUrl(raw.learnMoreUrl) : undefined,
  };
}

const VENDOR_HOSTS = ["chatgpt.com", "openai.com", "anthropic.com", "claude.com", "opencode.ai"];

export function vendorUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  return VENDOR_HOSTS.some(vendor => host === vendor || host.endsWith(`.${vendor}`)) ? url.toString() : undefined;
}

export function firstVendorUrl(raw: string | undefined | null): string | undefined {
  for (const match of (raw ?? "").matchAll(/https:\/\/[^\s<>()[\]`'"]+/g)) {
    const url = vendorUrl(match[0].replace(/[.,;:!?]+$/, ""));
    if (url) return url;
  }
  return undefined;
}

function dataField(item: ConversationItem, key: string): unknown {
  return item.data[key] ?? record(item.data.data)?.[key];
}

function sameText(left: string, right: string): boolean {
  const a = left.trim();
  return a.length > 0 && a === right.trim();
}

function failureRank(failure: ProviderFailure | null): number {
  if (!failure) return 0;
  const known = failure.category !== "unknown" ? 1 : 0;
  return (failure.source === "typed" ? 3 : 1) + known;
}

export function foldRepeatedFailures(items: readonly ConversationItem[]): ConversationItem[] {
  const dropped = new Set<number>();
  const adopted = new Map<number, unknown>();
  let turnStart = 0;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.type === "message" && item.role === "user") {
      turnStart = index + 1;
      continue;
    }
    if (item.type !== "error" || item.status === "retrying" || item.status === "degraded") continue;
    let matchedError: number | undefined;
    for (let earlier = turnStart; earlier < index; earlier += 1) {
      const candidate = items[earlier];
      if (dropped.has(earlier) || !sameText(candidate.text, item.text)) continue;
      if (candidate.type === "message" && candidate.role === "assistant" && dataField(candidate, "model") === "<synthetic>") {
        dropped.add(earlier);
        continue;
      }
      if (matchedError === undefined && candidate.type === "error" && candidate.status !== "retrying" && candidate.status !== "degraded") {
        matchedError = earlier;
        dropped.add(index);
        const current = readProviderFailure(adopted.has(earlier) ? { failure: adopted.get(earlier) } : candidate.data);
        const incoming = readProviderFailure(item.data);
        if (failureRank(incoming) > failureRank(current)) {
          adopted.set(earlier, dataField(item, "failure"));
        }
      }
    }
  }
  if (!dropped.size) return items as ConversationItem[];
  return items.flatMap((item, index) => {
    if (dropped.has(index)) return [];
    const failure = adopted.get(index);
    return failure === undefined ? [item] : [{ ...item, data: { ...item.data, failure } }];
  });
}
