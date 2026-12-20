import { INGEST_LIMITS } from "../telemetry-ingest";
import type { LogRecord, OtlpValue } from "./decode";

export interface AttributeReader {
  get(key: string): OtlpValue | undefined;
}

const BRIDGE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const REPO_PART = /^[A-Za-z0-9._-]{1,100}$/;
const DECIMAL = /^\d{1,20}(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/;

export function merged(record: LogRecord): AttributeReader {
  return { get: (key) => (record.attributes.has(key) ? record.attributes.get(key) : record.resource.get(key)) };
}

export function eventName(record: LogRecord, attributes: AttributeReader): string | null {
  const named = attributes.get("event.name");
  if (typeof named === "string" && named !== "") return named;
  if (record.eventName) return record.eventName;
  return typeof record.body === "string" && record.body !== "" ? record.body : null;
}

function printable(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return value.trim().length > 0;
}

export function rawString(attributes: AttributeReader, key: string): string | undefined {
  const value = attributes.get(key);
  return typeof value === "string" ? value : undefined;
}

export function text(attributes: AttributeReader, key: string, max: number): string | undefined {
  const value = rawString(attributes, key);
  return value !== undefined && value.length <= max && printable(value) ? value : undefined;
}

export function bridgeId(attributes: AttributeReader, key: string): string | undefined {
  const value = rawString(attributes, key);
  return value !== undefined && BRIDGE_ID.test(value) && value !== "." && value !== ".." ? value : undefined;
}

function numeric(value: OtlpValue | undefined): number | undefined {
  if (typeof value === "bigint") return value >= 0n && value <= BigInt(INGEST_LIMITS.maxCount) ? Number(value) : undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && DECIMAL.test(value)) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function count(attributes: AttributeReader, key: string): number | undefined {
  const value = numeric(attributes.get(key));
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= INGEST_LIMITS.maxCount ? value : undefined;
}

export function microusd(attributes: AttributeReader, key: string): number | undefined {
  const value = numeric(attributes.get(key));
  if (value === undefined || value < 0) return undefined;
  const micro = Math.round(value * 1_000_000);
  return micro <= INGEST_LIMITS.maxCount ? micro : undefined;
}

export function flag(attributes: AttributeReader, key: string): boolean | undefined {
  const value = attributes.get(key);
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

export function repository(owner: string | undefined, name: string | undefined): string | undefined {
  if (owner === undefined || name === undefined) return undefined;
  if (!REPO_PART.test(owner) || !REPO_PART.test(name)) return undefined;
  if ([owner, name].some((part) => part === "." || part === "..")) return undefined;
  return `${owner}/${name}`.toLowerCase();
}

export function repositoryOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const [owner, name, ...rest] = value.split("/");
  return rest.length === 0 ? repository(owner, name) : undefined;
}

export function promptText(value: string | undefined, redacted: string): string | undefined {
  if (value === undefined || value === "" || value === redacted) return undefined;
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= INGEST_LIMITS.maxTextBytes) return value;
  let end = INGEST_LIMITS.maxTextBytes;
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}
