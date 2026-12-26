import { INGEST_LIMITS } from "../telemetry-ingest";
import type { LogRecord, OtlpValue } from "./decode";

/** What the readers need of a record's attributes: a lookup by name. */
export interface AttributeReader {
  get(key: string): OtlpValue | undefined;
}

/**
 * Reading OTLP attributes the way the mapping tables need them. Every reader
 * answers undefined for anything missing or not of its shape, so a field a
 * source did not report is left out rather than stored as 0 or "".
 */

const BRIDGE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const REPO_PART = /^[A-Za-z0-9._-]{1,100}$/;
/** A non-negative decimal, as `String(number)` writes one: `0.25`, or `5e-7` below a millionth. */
const DECIMAL = /^\d{1,20}(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/;

/**
 * Resource and record attributes together; the record wins. A lookup in
 * each, not a copy: one resource is shared by up to 2,000 records, and
 * copying a large one into every record costs a request its CPU budget.
 */
export function merged(record: LogRecord): AttributeReader {
  return { get: (key) => (record.attributes.has(key) ? record.attributes.get(key) : record.resource.get(key)) };
}

/** The event's name: `event.name`, else the record's event name, else a string body. */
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

/** Printable text of at most `max` characters. */
export function text(attributes: AttributeReader, key: string, max: number): string | undefined {
  const value = rawString(attributes, key);
  return value !== undefined && value.length <= max && printable(value) ? value : undefined;
}

/** A contract id; anything else is left out. */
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

/** A whole count from 0 to the contract's maximum. */
export function count(attributes: AttributeReader, key: string): number | undefined {
  const value = numeric(attributes.get(key));
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= INGEST_LIMITS.maxCount ? value : undefined;
}

/** Dollars as micro-USD, rounded. */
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

/** `owner/name`, lowercased, from two attributes or one. */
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

/** A prompt's text within the contract's 16 KB, cut on a character boundary. */
export function promptText(value: string | undefined, redacted: string): string | undefined {
  if (value === undefined || value === "" || value === redacted) return undefined;
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength <= INGEST_LIMITS.maxTextBytes) return value;
  let end = INGEST_LIMITS.maxTextBytes;
  // Back up past continuation bytes so the cut never splits a character.
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}
