// OTLP decoding (Team Dashboard 18): protobuf and JSON into one record shape,
// gzip, the caps, and what a malformed body gets.

import { describe, expect, it } from "vitest";
import { HttpError } from "../src/http";
import {
  decodeLogs,
  decodeMetrics,
  encodingOf,
  exportResponse,
  OTLP_LIMITS,
  readOtlpBody,
  type LogRecord,
  type OtlpValue,
} from "../src/otlp/decode";
import { eventIdFor } from "../src/otlp/route";
import codexExec from "./fixtures/otlp/codex-exec-0.172.0.json";
import { gzip, logsJson, logsProtobuf, metricsProtobuf, type Json } from "./otlp-encode";

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const attribute = (key: string, value: unknown) => ({ key, value });
/** A request with one record whose one attribute `key` has this AnyValue. */
const oneAttribute = (key: string, value: unknown) => ({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [attribute(key, value)] }] }] }] });
const withInt = (intValue: unknown) => oneAttribute("n", { intValue });
const spelled = (bytesValue: string) => oneAttribute("b", { bytesValue });

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`;
    throw error;
  }
  return "decoded";
}

async function failureOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof HttpError) return `${error.status} ${error.code}`;
    throw error;
  }
  return "read";
}

/** A record as plain data, so two decodes can be compared. */
function plain(record: LogRecord) {
  const value = (item: OtlpValue): unknown =>
    item instanceof Map ? Object.fromEntries([...item].map(([key, inner]) => [key, value(inner)])) : Array.isArray(item) ? item.map(value) : item;
  return {
    time: record.timeUnixNano,
    name: record.attributes.get("event.name"),
    attributes: value(record.attributes),
    resource: value(record.resource),
  };
}

describe("the recorded Codex export", () => {
  it("decodes the same from JSON and from protobuf", () => {
    const fromJson = decodeLogs(json(codexExec), "json");
    const fromProtobuf = decodeLogs(logsProtobuf(codexExec as Json), "protobuf");
    expect(fromJson.length).toBe(28);
    expect(fromProtobuf.map(plain)).toEqual(fromJson.map(plain));
  });

  it("keeps int, string and bool attributes as Codex sent them", () => {
    const completed = decodeLogs(json(codexExec), "json").find(
      (record) => record.attributes.get("event.kind") === "response.completed" && record.attributes.get("output_token_count") === "41",
    );
    expect(completed?.attributes.get("input_token_count")).toBe("21657");
    expect(completed?.attributes.get("cached_token_count")).toBe(8320n);
    expect(completed?.resource.get("service.name")).toBe("codex_exec");
    expect(completed?.timeUnixNano).toBeTypeOf("bigint");
  });
});

describe("protobuf", () => {
  const one = logsProtobuf(logsJson({ "service.name": "claude-code" }, [{ name: "api_request", at: "2026-12-18T10:00:00Z", attributes: { input_tokens: 5 } }]));

  it("reads a record's time, name and attributes of every kind", () => {
    const request = logsJson({}, [
      {
        name: "x",
        at: "2026-12-18T10:00:00Z",
        attributes: { s: "text", b: true, i: -3n, d: 1.25, a: ["one", 2n], kv: { inner: "yes" } },
      },
    ]);
    const [record] = decodeLogs(logsProtobuf(request), "protobuf");
    expect(record?.timeUnixNano).toBe(BigInt(Date.parse("2026-12-18T10:00:00Z")) * 1_000_000n);
    expect(plain(record as LogRecord).attributes).toEqual({ "event.name": "x", s: "text", b: true, i: -3n, d: 1.25, a: ["one", 2n], kv: { inner: "yes" } });
  });

  it("skips unknown fields by wire type", () => {
    // Field 15, each wire type OTLP may use, before the real request.
    const unknown = [0x78, 0x01, 0x79, 0, 0, 0, 0, 0, 0, 0, 0, 0x7a, 0x01, 0x00, 0x7d, 0, 0, 0, 0];
    const records = decodeLogs(new Uint8Array([...unknown, ...one]), "protobuf");
    expect(records).toHaveLength(1);
  });

  it("answers 400 for a truncated varint, a length past the end, a group, or a field 0", () => {
    expect(failure(() => decodeLogs(new Uint8Array([0x0a, 0x80]), "protobuf"))).toBe("400 bad_request");
    expect(failure(() => decodeLogs(new Uint8Array([0x0a, 0x05, 0x00]), "protobuf"))).toBe("400 bad_request");
    expect(failure(() => decodeLogs(new Uint8Array([0x0b]), "protobuf"))).toBe("400 bad_request");
    expect(failure(() => decodeLogs(new Uint8Array([0x0c]), "protobuf"))).toBe("400 bad_request");
    expect(failure(() => decodeLogs(new Uint8Array([0x00, 0x00]), "protobuf"))).toBe("400 bad_request");
    expect(failure(() => decodeLogs(one.subarray(0, one.length - 1), "protobuf"))).toBe("400 bad_request");
  });

  it("answers 400 for a known field sent with the wrong wire type", () => {
    // resource_logs (1) as a varint.
    expect(failure(() => decodeLogs(new Uint8Array([0x08, 0x01]), "protobuf"))).toBe("400 bad_request");
  });

  it("answers 400 past 32 levels of nesting", () => {
    let value: unknown = "leaf";
    for (let depth = 0; depth < 40; depth += 1) value = [value];
    const request = logsJson({}, [{ name: "x", at: "2026-12-18T10:00:00Z", attributes: { deep: value } }]);
    expect(failure(() => decodeLogs(logsProtobuf(request), "protobuf"))).toBe("400 bad_request");
    expect(failure(() => decodeLogs(json(request), "json"))).toBe("400 bad_request");
  });

  it("answers 413 past 2,000 records", () => {
    const at = "2026-12-18T10:00:00Z";
    const many = (count: number) => logsJson({}, Array.from({ length: count }, () => ({ name: "x", at, attributes: {} })));
    expect(decodeLogs(logsProtobuf(many(OTLP_LIMITS.maxRecords)), "protobuf")).toHaveLength(2000);
    expect(failure(() => decodeLogs(logsProtobuf(many(OTLP_LIMITS.maxRecords + 1)), "protobuf"))).toBe("413 body_too_large");
    expect(failure(() => decodeLogs(json(many(OTLP_LIMITS.maxRecords + 1)), "json"))).toBe("413 body_too_large");
  });

  it("counts a metrics request's data points", () => {
    expect(decodeMetrics(metricsProtobuf(7), "protobuf")).toEqual({ dataPoints: 7 });
  });
});

describe("JSON", () => {
  it("accepts int64 as a number or a decimal string, past the safe range", () => {
    const request = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: 1_766_052_000_000_000_000,
                  attributes: [
                    { key: "big", value: { intValue: "9007199254740993" } },
                    { key: "small", value: { intValue: 12 } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const [record] = decodeLogs(json(request), "json");
    expect(record?.attributes.get("big")).toBe(9_007_199_254_740_993n);
    expect(record?.attributes.get("small")).toBe(12n);
  });

  it("reads proto3 JSON's NaN, Infinity and null fields instead of refusing the whole request", () => {
    const request = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: "1766052000000000000",
                  attributes: [
                    attribute("nan", { doubleValue: "NaN" }),
                    attribute("up", { doubleValue: "Infinity" }),
                    attribute("down", { doubleValue: "-Infinity" }),
                    attribute("unset", { doubleValue: null }),
                    attribute("both", { stringValue: null, intValue: "7" }),
                    attribute("kept", { stringValue: "yes" }),
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const attributes = decodeLogs(json(request), "json")[0]?.attributes;
    expect(attributes?.get("nan")).toBeNaN();
    expect([attributes?.get("up"), attributes?.get("down")]).toEqual([Infinity, -Infinity]);
    expect(attributes?.has("unset")).toBe(false);
    expect(attributes?.get("both")).toBe(7n);
    expect(attributes?.get("kept")).toBe("yes");
    for (const bad of ["nan", "inf", "1e", ""]) {
      const body = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [attribute("x", { doubleValue: bad })] }] }] }] };
      expect(failure(() => decodeLogs(json(body), "json")), bad).toBe("400 bad_request");
    }
  });

  it("answers 400 for an integer wider than 64 bits, as a JSON number or a string", () => {
    for (const wide of [1e308, 2 ** 64, -(2 ** 63) * 2, "18446744073709551616", "-9223372036854775809"]) {
      expect(failure(() => decodeLogs(json(withInt(wide)), "json")), String(wide)).toBe("400 bad_request");
    }
    const timed = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: 1e308 }] }] }] };
    expect(failure(() => decodeLogs(json(timed), "json"))).toBe("400 bad_request");
    // The widest that fit still decode: an unsigned 64-bit value wraps to the signed one protobuf would give.
    expect(decodeLogs(json(withInt("18446744073709551615")), "json")[0]?.attributes.get("n")).toBe(-1n);
    expect(decodeLogs(json(withInt(-(2 ** 63))), "json")[0]?.attributes.get("n")).toBe(-(2n ** 63n));
  });

  it("reads a JSON bytesValue as the bytes its base64 spells, as protobuf sends them", async () => {
    const raw = new Uint8Array([0x00, 0xfb, 0xff, 0x10, 0x80]);
    const request = logsJson({ "service.name": "claude-code" }, [{ name: "api_request", at: "2026-12-18T19:00:00Z", attributes: { trace: raw } }]);
    const [fromJson] = decodeLogs(json(request), "json");
    const [fromProtobuf] = decodeLogs(logsProtobuf(request), "protobuf");
    expect(fromJson?.attributes.get("trace")).toEqual(raw);
    expect(fromProtobuf?.attributes.get("trace")).toEqual(raw);
    expect(await eventIdFor("ik_test", fromJson as LogRecord)).toBe(await eventIdFor("ik_test", fromProtobuf as LogRecord));
    // URL-safe and unpadded spellings are the same bytes; text that is not base64 is refused.
    expect(decodeLogs(json(spelled("APv_EIA")), "json")[0]?.attributes.get("b")).toEqual(raw);
    for (const bad of ["not base64!", "A"]) expect(failure(() => decodeLogs(json(spelled(bad)), "json")), bad).toBe("400 bad_request");
  });

  it("reads a null resource, event name or metric kind as one not sent", () => {
    const logs = {
      resourceLogs: [
        { resource: null, scopeLogs: [{ scope: null, logRecords: [{ timeUnixNano: "1766052000000000000", eventName: null, body: null, attributes: null }] }] },
      ],
    };
    expect(decodeLogs(json(logs), "json")).toEqual([{ resource: new Map(), timeUnixNano: 1_766_052_000_000_000_000n, eventName: null, body: undefined, attributes: new Map() }]);
    const metrics = { resourceMetrics: [{ resource: null, scopeMetrics: [{ metrics: [{ name: "m", gauge: null, sum: { dataPoints: [{}, {}] }, histogram: null }] }] }] };
    expect(decodeMetrics(json(metrics), "json")).toEqual({ dataPoints: 2 });
    // A field of the wrong type is still refused.
    const named = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ eventName: 7 }] }] }] };
    expect(failure(() => decodeLogs(json(named), "json"))).toBe("400 bad_request");
  });

  it("takes the observed time when the record has none", () => {
    const request = { resourceLogs: [{ scopeLogs: [{ logRecords: [{ observedTimeUnixNano: "1766052000000000000" }] }] }] };
    expect(decodeLogs(json(request), "json")[0]?.timeUnixNano).toBe(1_766_052_000_000_000_000n);
  });

  it("answers 400 for a body that is not an OTLP request, quoting nothing", () => {
    for (const body of ["{", "[]", '{"resourceLogs":{}}', '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"attributes":[{"value":{}}]}]}]}]}']) {
      expect(failure(() => decodeLogs(new TextEncoder().encode(body), "json")), body).toBe("400 bad_request");
    }
  });
});

const post = (body: Uint8Array, headers: Record<string, string> = {}) =>
  new Request("https://cloud.test/v1/otlp/v1/logs", { method: "POST", headers: { "content-type": "application/x-protobuf", ...headers }, body });

describe("the request", () => {

  it("takes protobuf or JSON and nothing else", () => {
    expect(encodingOf("application/x-protobuf")).toBe("protobuf");
    expect(encodingOf("application/json; charset=utf-8")).toBe("json");
    expect(failure(() => encodingOf("text/plain"))).toBe("415 unsupported_media_type");
    expect(failure(() => encodingOf(null))).toBe("415 unsupported_media_type");
  });

  it("gunzips a gzip body", async () => {
    const body = new Uint8Array([1, 2, 3, 4]);
    expect(await readOtlpBody(post(await gzip(body), { "content-encoding": "gzip" }))).toEqual(body);
  });

  it("answers 413 past 1 MB on the wire or 4 MB after gunzip, and 400 for a broken gzip", async () => {
    expect(await failureOf(() => readOtlpBody(post(new Uint8Array(OTLP_LIMITS.maxBodyBytes + 1))))).toBe("413 body_too_large");
    const bomb = await gzip(new Uint8Array(OTLP_LIMITS.maxInflatedBytes + 1));
    expect(bomb.byteLength).toBeLessThan(OTLP_LIMITS.maxBodyBytes);
    expect(await failureOf(() => readOtlpBody(post(bomb, { "content-encoding": "gzip" })))).toBe("413 body_too_large");
    expect(await failureOf(() => readOtlpBody(post(new Uint8Array([1, 2, 3]), { "content-encoding": "gzip" })))).toBe("400 bad_request");
    expect(await failureOf(() => readOtlpBody(post(new Uint8Array([1]), { "content-encoding": "br" })))).toBe("415 unsupported_media_type");
  });
});

describe("the answer", () => {
  it("leaves partial success unset when everything was taken", async () => {
    expect(await exportResponse("logs", "json", 0, "").json()).toEqual({});
    expect(new Uint8Array(await exportResponse("logs", "protobuf", 0, "").arrayBuffer())).toEqual(new Uint8Array());
  });

  it("names what was not stored, in the request's encoding", async () => {
    expect(await exportResponse("logs", "json", 3, "3 unknown event").json()).toEqual({
      partialSuccess: { rejectedLogRecords: 3, errorMessage: "3 unknown event" },
    });
    expect(await exportResponse("metrics", "json", 2, "m").json()).toEqual({ partialSuccess: { rejectedDataPoints: 2, errorMessage: "m" } });
    const bytes = new Uint8Array(await exportResponse("logs", "protobuf", 300, "ab").arrayBuffer());
    // partial_success { rejected_log_records: 300, error_message: "ab" }
    expect([...bytes]).toEqual([0x0a, 0x07, 0x08, 0xac, 0x02, 0x12, 0x02, 0x61, 0x62]);
  });
});
