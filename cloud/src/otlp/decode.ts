import { fromBase64 } from "../bytes";
import { badRequest, HttpError } from "../http";

/**
 * OTLP over HTTP, read without a protobuf library: `ExportLogsServiceRequest`
 * and `ExportMetricsServiceRequest` as protobuf or as the OTLP JSON form, into
 * one record shape. Only what Bridge reads is kept: resource attributes, a
 * record's times, event name, body and attributes, and a metric's data point
 * count. Unknown fields are skipped by wire type; anything malformed is a 400
 * and nothing from the request is stored.
 */

export const OTLP_LIMITS = {
  /** On the wire. */
  maxBodyBytes: 1024 * 1024,
  /** After gunzip. */
  maxInflatedBytes: 4 * 1024 * 1024,
  maxRecords: 2000,
  maxDepth: 32,
} as const;

/** An OTLP `AnyValue`. Integers stay exact as bigint. */
export type OtlpValue = string | boolean | number | bigint | Uint8Array | OtlpValue[] | Attributes;
export type Attributes = Map<string, OtlpValue>;

export interface LogRecord {
  resource: Attributes;
  /** Nanoseconds since the epoch: `time_unix_nano`, else `observed_time_unix_nano`; null when neither is set. */
  timeUnixNano: bigint | null;
  eventName: string | null;
  body: OtlpValue | undefined;
  attributes: Attributes;
}

export interface MetricsSummary {
  dataPoints: number;
}

const malformed = () => badRequest("body: not a valid OTLP request");
const tooMany = () => new HttpError(413, "body_too_large", `body: at most ${OTLP_LIMITS.maxRecords} log records`);

// ------------------------------------------------------------------ protobuf

const WIRE_VARINT = 0;
const WIRE_I64 = 1;
const WIRE_LEN = 2;
const WIRE_I32 = 5;

class Reader {
  offset: number;
  constructor(
    readonly bytes: Uint8Array,
    start: number,
    readonly end: number,
    readonly depth: number,
  ) {
    this.offset = start;
    if (depth > OTLP_LIMITS.maxDepth) throw malformed();
  }

  get done(): boolean {
    return this.offset >= this.end;
  }

  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let index = 0; index < 10; index += 1) {
      if (this.offset >= this.end) throw malformed();
      const byte = this.bytes[this.offset] as number;
      this.offset += 1;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return BigInt.asUintN(64, result);
      shift += 7n;
    }
    throw malformed();
  }

  /** A varint that must fit a length or a tag. */
  small(): number {
    const value = this.varint();
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw malformed();
    return Number(value);
  }

  fixed64(): bigint {
    if (this.offset + 8 > this.end) throw malformed();
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 8);
    this.offset += 8;
    return view.getBigUint64(0, true);
  }

  double(): number {
    if (this.offset + 8 > this.end) throw malformed();
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 8);
    this.offset += 8;
    return view.getFloat64(0, true);
  }

  /** The bounds of a length-delimited field. */
  span(): { start: number; end: number } {
    const length = this.small();
    const start = this.offset;
    if (length > this.end - start) throw malformed();
    this.offset = start + length;
    return { start, end: start + length };
  }

  nested(): Reader {
    const { start, end } = this.span();
    return new Reader(this.bytes, start, end, this.depth + 1);
  }

  string(): string {
    const { start, end } = this.span();
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(this.bytes.subarray(start, end));
    } catch {
      throw malformed();
    }
  }

  tag(): { field: number; wire: number } {
    const tag = this.small();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field === 0) throw malformed();
    return { field, wire };
  }

  skip(wire: number): void {
    switch (wire) {
      case WIRE_VARINT:
        this.varint();
        return;
      case WIRE_I64:
        if (this.offset + 8 > this.end) throw malformed();
        this.offset += 8;
        return;
      case WIRE_LEN:
        this.span();
        return;
      case WIRE_I32:
        if (this.offset + 4 > this.end) throw malformed();
        this.offset += 4;
        return;
      default:
        // Groups (3, 4) and anything else: OTLP never uses them.
        throw malformed();
    }
  }

  /** Each field of this message, in order; the callback reads or skips its value. */
  each(visit: (field: number, wire: number) => boolean): void {
    while (!this.done) {
      const { field, wire } = this.tag();
      if (!visit(field, wire)) this.skip(wire);
    }
    if (this.offset !== this.end) throw malformed();
  }
}

function expectWire(actual: number, expected: number): void {
  if (actual !== expected) throw malformed();
}

function pbAnyValue(reader: Reader): OtlpValue | undefined {
  let value: OtlpValue | undefined;
  reader.each((field, wire) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_LEN);
        value = reader.string();
        return true;
      case 2:
        expectWire(wire, WIRE_VARINT);
        value = reader.varint() !== 0n;
        return true;
      case 3:
        expectWire(wire, WIRE_VARINT);
        value = BigInt.asIntN(64, reader.varint());
        return true;
      case 4:
        expectWire(wire, WIRE_I64);
        value = reader.double();
        return true;
      case 5: {
        expectWire(wire, WIRE_LEN);
        const array = reader.nested();
        const values: OtlpValue[] = [];
        array.each((inner, innerWire) => {
          if (inner !== 1) return false;
          expectWire(innerWire, WIRE_LEN);
          const item = pbAnyValue(array.nested());
          if (item !== undefined) values.push(item);
          return true;
        });
        value = values;
        return true;
      }
      case 6: {
        expectWire(wire, WIRE_LEN);
        const pairs = reader.nested();
        const out: Attributes = new Map();
        pairs.each((inner, innerWire) => {
          if (inner !== 1) return false;
          expectWire(innerWire, WIRE_LEN);
          pbKeyValue(pairs.nested(), out);
          return true;
        });
        value = out;
        return true;
      }
      case 7: {
        expectWire(wire, WIRE_LEN);
        const { start, end } = reader.span();
        value = reader.bytes.slice(start, end);
        return true;
      }
      default:
        return false;
    }
  });
  return value;
}

function pbKeyValue(reader: Reader, into: Attributes): void {
  let key: string | null = null;
  let value: OtlpValue | undefined;
  reader.each((field, wire) => {
    if (field === 1) {
      expectWire(wire, WIRE_LEN);
      key = reader.string();
      return true;
    }
    if (field === 2) {
      expectWire(wire, WIRE_LEN);
      value = pbAnyValue(reader.nested());
      return true;
    }
    return false;
  });
  if (key !== null && value !== undefined) into.set(key, value);
}

function pbResource(reader: Reader): Attributes {
  const attributes: Attributes = new Map();
  reader.each((field, wire) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    pbKeyValue(reader.nested(), attributes);
    return true;
  });
  return attributes;
}

function pbLogRecord(reader: Reader, resource: Attributes): LogRecord {
  let time = 0n;
  let observed = 0n;
  let eventName: string | null = null;
  let body: OtlpValue | undefined;
  const attributes: Attributes = new Map();
  reader.each((field, wire) => {
    switch (field) {
      case 1:
        expectWire(wire, WIRE_I64);
        time = reader.fixed64();
        return true;
      case 11:
        expectWire(wire, WIRE_I64);
        observed = reader.fixed64();
        return true;
      case 5:
        expectWire(wire, WIRE_LEN);
        body = pbAnyValue(reader.nested());
        return true;
      case 6:
        expectWire(wire, WIRE_LEN);
        pbKeyValue(reader.nested(), attributes);
        return true;
      case 12:
        expectWire(wire, WIRE_LEN);
        eventName = reader.string();
        return true;
      default:
        return false;
    }
  });
  const at = time !== 0n ? time : observed;
  return { resource, timeUnixNano: at === 0n ? null : at, eventName: eventName || null, body, attributes };
}

function decodeLogsProtobuf(bytes: Uint8Array): LogRecord[] {
  const records: LogRecord[] = [];
  const root = new Reader(bytes, 0, bytes.byteLength, 0);
  root.each((field, wire) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    const resourceLogs = root.nested();
    let resource: Attributes = new Map();
    const scopes: Reader[] = [];
    resourceLogs.each((inner, innerWire) => {
      if (inner === 1) {
        expectWire(innerWire, WIRE_LEN);
        resource = pbResource(resourceLogs.nested());
        return true;
      }
      if (inner === 2) {
        expectWire(innerWire, WIRE_LEN);
        // The resource may follow its scopes on the wire: read scopes after.
        scopes.push(resourceLogs.nested());
        return true;
      }
      return false;
    });
    for (const scope of scopes) {
      scope.each((inner, innerWire) => {
        if (inner !== 2) return false;
        expectWire(innerWire, WIRE_LEN);
        if (records.length >= OTLP_LIMITS.maxRecords) throw tooMany();
        records.push(pbLogRecord(scope.nested(), resource));
        return true;
      });
    }
    return true;
  });
  return records;
}

/** Data point fields of each metric kind: gauge 5, sum 7, histogram 9, exponential histogram 10, summary 11. */
const METRIC_DATA_FIELDS = new Set([5, 7, 9, 10, 11]);

function decodeMetricsProtobuf(bytes: Uint8Array): MetricsSummary {
  let dataPoints = 0;
  const root = new Reader(bytes, 0, bytes.byteLength, 0);
  root.each((field, wire) => {
    if (field !== 1) return false;
    expectWire(wire, WIRE_LEN);
    const resourceMetrics = root.nested();
    resourceMetrics.each((inner, innerWire) => {
      if (inner === 1) {
        expectWire(innerWire, WIRE_LEN);
        pbResource(resourceMetrics.nested());
        return true;
      }
      if (inner !== 2) return false;
      expectWire(innerWire, WIRE_LEN);
      const scope = resourceMetrics.nested();
      scope.each((scopeField, scopeWire) => {
        if (scopeField !== 2) return false;
        expectWire(scopeWire, WIRE_LEN);
        const metric = scope.nested();
        metric.each((metricField, metricWire) => {
          if (!METRIC_DATA_FIELDS.has(metricField)) return false;
          expectWire(metricWire, WIRE_LEN);
          const data = metric.nested();
          data.each((dataField, dataWire) => {
            if (dataField !== 1) return false;
            expectWire(dataWire, WIRE_LEN);
            data.span();
            dataPoints += 1;
            return true;
          });
          return true;
        });
        return true;
      });
      return true;
    });
    return true;
  });
  return { dataPoints };
}

// ---------------------------------------------------------------------- JSON

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function list(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw malformed();
  return value;
}

const INT = /^-?\d{1,20}$/;

/** A 64-bit integer, signed or not, written as a JSON number or a decimal string; nothing wider. */
function jsonInt(value: unknown): bigint {
  let parsed: bigint | undefined;
  if (typeof value === "number" && Number.isInteger(value)) parsed = BigInt(value);
  else if (typeof value === "string" && INT.test(value)) parsed = BigInt(value);
  if (parsed !== undefined && parsed >= -(2n ** 63n) && parsed < 2n ** 64n) return parsed;
  throw malformed();
}

function jsonNanos(value: unknown): bigint | null {
  if (value === undefined || value === null) return null;
  const nanos = jsonInt(value);
  return nanos <= 0n ? null : nanos;
}

/** Proto3 JSON's spellings of the doubles JSON has no number for. */
const NON_FINITE = new Set(["NaN", "Infinity", "-Infinity"]);

function jsonAnyValue(raw: unknown, depth: number): OtlpValue | undefined {
  if (depth > OTLP_LIMITS.maxDepth) throw malformed();
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw malformed();
  // Proto3 JSON: a field set to null is a field not sent.
  const value = Object.fromEntries(Object.entries(raw).filter(([, field]) => field !== null));
  if ("stringValue" in value) {
    if (typeof value.stringValue !== "string") throw malformed();
    return value.stringValue;
  }
  if ("boolValue" in value) {
    if (typeof value.boolValue !== "boolean") throw malformed();
    return value.boolValue;
  }
  if ("intValue" in value) return BigInt.asIntN(64, jsonInt(value.intValue));
  if ("doubleValue" in value) {
    const double = value.doubleValue;
    if (typeof double === "number") return double;
    if (typeof double === "string" && double.trim() !== "" && (Number.isFinite(Number(double)) || NON_FINITE.has(double))) return Number(double);
    throw malformed();
  }
  if ("arrayValue" in value) {
    const array = value.arrayValue;
    if (!isObject(array)) throw malformed();
    return list(array.values).flatMap((item) => {
      const parsed = jsonAnyValue(item, depth + 1);
      return parsed === undefined ? [] : [parsed];
    });
  }
  if ("kvlistValue" in value) {
    const kv = value.kvlistValue;
    if (!isObject(kv)) throw malformed();
    return jsonAttributes(kv.values, depth + 1);
  }
  if ("bytesValue" in value) {
    // Proto3 JSON writes bytes in base64, standard or URL-safe; protobuf sends the bytes themselves.
    if (typeof value.bytesValue !== "string") throw malformed();
    const bytes = fromBase64(value.bytesValue.replaceAll("-", "+").replaceAll("_", "/"));
    if (bytes === null) throw malformed();
    return bytes;
  }
  return undefined;
}

function jsonAttributes(value: unknown, depth: number): Attributes {
  if (depth > OTLP_LIMITS.maxDepth) throw malformed();
  const out: Attributes = new Map();
  for (const item of list(value)) {
    if (!isObject(item) || typeof item.key !== "string") throw malformed();
    const parsed = jsonAnyValue(item.value, depth + 1);
    if (parsed !== undefined) out.set(item.key, parsed);
  }
  return out;
}

function jsonBody(bytes: Uint8Array): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    // The parser's message quotes the body, so it is dropped, not forwarded.
    throw malformed();
  }
  if (!isObject(parsed)) throw malformed();
  return parsed;
}

function decodeLogsJson(bytes: Uint8Array): LogRecord[] {
  const body = jsonBody(bytes);
  const records: LogRecord[] = [];
  for (const resourceLogs of list(body.resourceLogs)) {
    if (!isObject(resourceLogs)) throw malformed();
    // Proto3 JSON: a field set to null is a field not sent, here and below.
    const resourceRaw = resourceLogs.resource ?? undefined;
    if (resourceRaw !== undefined && !isObject(resourceRaw)) throw malformed();
    const resource = jsonAttributes(resourceRaw?.attributes, 1);
    for (const scope of list(resourceLogs.scopeLogs)) {
      if (!isObject(scope)) throw malformed();
      for (const record of list(scope.logRecords)) {
        if (!isObject(record)) throw malformed();
        if (records.length >= OTLP_LIMITS.maxRecords) throw tooMany();
        const time = jsonNanos(record.timeUnixNano) ?? jsonNanos(record.observedTimeUnixNano);
        const eventName = record.eventName ?? undefined;
        if (eventName !== undefined && typeof eventName !== "string") throw malformed();
        records.push({
          resource,
          timeUnixNano: time,
          eventName: eventName || null,
          body: jsonAnyValue(record.body, 1),
          attributes: jsonAttributes(record.attributes, 1),
        });
      }
    }
  }
  return records;
}

const METRIC_KINDS = ["gauge", "sum", "histogram", "exponentialHistogram", "summary"];

function decodeMetricsJson(bytes: Uint8Array): MetricsSummary {
  const body = jsonBody(bytes);
  let dataPoints = 0;
  for (const resourceMetrics of list(body.resourceMetrics)) {
    if (!isObject(resourceMetrics)) throw malformed();
    for (const scope of list(resourceMetrics.scopeMetrics)) {
      if (!isObject(scope)) throw malformed();
      for (const metric of list(scope.metrics)) {
        if (!isObject(metric)) throw malformed();
        for (const kind of METRIC_KINDS) {
          const data = metric[kind];
          if (data === undefined || data === null) continue;
          if (!isObject(data)) throw malformed();
          dataPoints += list(data.dataPoints).length;
        }
      }
    }
  }
  return { dataPoints };
}

// ------------------------------------------------------------------- request

export type Encoding = "protobuf" | "json";

export function encodingOf(contentType: string | null): Encoding {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase();
  if (type === "application/x-protobuf") return "protobuf";
  if (type === "application/json") return "json";
  throw new HttpError(415, "unsupported_media_type");
}

const bodyTooLarge = () => new HttpError(413, "body_too_large");

/** The request body, gunzipped when it says so, within both caps. */
export async function readOtlpBody(request: Request): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > OTLP_LIMITS.maxBodyBytes) throw bodyTooLarge();
  const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (encoding !== "gzip" && encoding !== "identity") throw new HttpError(415, "unsupported_media_type", "content-encoding: gzip or none");
  if (!request.body) return new Uint8Array(0);
  const wire = await collect(request.body, OTLP_LIMITS.maxBodyBytes);
  if (encoding === "identity") return wire;
  return gunzip(wire);
}

async function collect(stream: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as ReadableStreamReadResult<Uint8Array>;
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw bodyTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  try {
    return await collect(stream, OTLP_LIMITS.maxInflatedBytes);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw malformed();
  }
}

export function decodeLogs(bytes: Uint8Array, encoding: Encoding): LogRecord[] {
  return encoding === "protobuf" ? decodeLogsProtobuf(bytes) : decodeLogsJson(bytes);
}

export function decodeMetrics(bytes: Uint8Array, encoding: Encoding): MetricsSummary {
  return encoding === "protobuf" ? decodeMetricsProtobuf(bytes) : decodeMetricsJson(bytes);
}

// ------------------------------------------------------------------ response

function varintBytes(value: number): number[] {
  const out: number[] = [];
  let rest = BigInt(value);
  do {
    let byte = Number(rest & 0x7fn);
    rest >>= 7n;
    if (rest > 0n) byte |= 0x80;
    out.push(byte);
  } while (rest > 0n);
  return out;
}

/**
 * An `Export{Logs,Metrics}ServiceResponse`. `partial_success` is left unset
 * when nothing was rejected, as the OTLP spec asks.
 */
export function exportResponse(kind: "logs" | "metrics", encoding: Encoding, rejected: number, message: string): Response {
  const headers = { "cache-control": "no-store" };
  if (encoding === "json") {
    const counter = kind === "logs" ? "rejectedLogRecords" : "rejectedDataPoints";
    const body = rejected > 0 || message ? { partialSuccess: { [counter]: rejected, errorMessage: message } } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { ...headers, "content-type": "application/json" } });
  }
  let bytes: number[] = [];
  if (rejected > 0 || message) {
    const text = [...new TextEncoder().encode(message)];
    const partial = [0x08, ...varintBytes(rejected), ...(text.length > 0 ? [0x12, ...varintBytes(text.length), ...text] : [])];
    bytes = [0x0a, ...varintBytes(partial.length), ...partial];
  }
  return new Response(new Uint8Array(bytes), { status: 200, headers: { ...headers, "content-type": "application/x-protobuf" } });
}
