// OTLP request builders for the tests: the JSON form, and the same request
// encoded as protobuf by a writer independent of the decoder under test.

export type Json = Record<string, unknown>;

/** An OTLP JSON `AnyValue` from a plain value: string, bytes, boolean, bigint (int), number (double), array or object. */
export function anyValue(value: unknown): Json {
  if (typeof value === "string") return { stringValue: value };
  if (value instanceof Uint8Array) return { bytesValue: btoa(String.fromCharCode(...value)) };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "bigint") return { intValue: String(value) };
  if (typeof value === "number") return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(anyValue) } };
  if (typeof value === "object" && value !== null) return { kvlistValue: { values: attributes(value as Json) } };
  throw new Error(`no AnyValue for ${String(value)}`);
}

export const attributes = (values: Json) => Object.entries(values).map(([key, value]) => ({ key, value: anyValue(value) }));

export interface RecordSpec {
  name: string;
  at: string;
  attributes: Json;
}

/** One `ExportLogsServiceRequest` in OTLP JSON with these records under one resource. */
export function logsJson(resource: Json, records: RecordSpec[]): Json {
  return {
    resourceLogs: [
      {
        resource: { attributes: attributes(resource) },
        scopeLogs: [
          {
            scope: { name: "test" },
            logRecords: records.map((record) => ({
              timeUnixNano: String(BigInt(Date.parse(record.at)) * 1_000_000n),
              attributes: attributes({ "event.name": record.name, ...record.attributes }),
            })),
          },
        ],
      },
    ],
  };
}

// ------------------------------------------------------------------ protobuf

class Writer {
  readonly bytes: number[] = [];

  varint(value: bigint) {
    let rest = BigInt.asUintN(64, value);
    do {
      let byte = Number(rest & 0x7fn);
      rest >>= 7n;
      if (rest > 0n) byte |= 0x80;
      this.bytes.push(byte);
    } while (rest > 0n);
  }

  tag(field: number, wire: number) {
    this.varint(BigInt(field * 8 + wire));
  }

  len(field: number, body: number[]) {
    this.tag(field, 2);
    this.varint(BigInt(body.length));
    for (const byte of body) this.bytes.push(byte);
  }

  string(field: number, value: string) {
    this.len(field, [...new TextEncoder().encode(value)]);
  }

  fixed64(field: number, value: bigint) {
    this.tag(field, 1);
    for (let index = 0n; index < 8n; index += 1n) this.bytes.push(Number((value >> (index * 8n)) & 0xffn));
  }

  double(field: number, value: number) {
    this.tag(field, 1);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    for (let index = 0; index < 8; index += 1) this.bytes.push(view.getUint8(index));
  }
}

const message = (build: (writer: Writer) => void) => {
  const writer = new Writer();
  build(writer);
  return writer.bytes;
};

function pbAny(value: Json): number[] {
  return message((w) => {
    if ("stringValue" in value) w.string(1, value.stringValue as string);
    else if ("boolValue" in value) {
      w.tag(2, 0);
      w.varint(value.boolValue ? 1n : 0n);
    } else if ("intValue" in value) {
      w.tag(3, 0);
      w.varint(BigInt(value.intValue as string));
    } else if ("doubleValue" in value) w.double(4, value.doubleValue as number);
    else if ("arrayValue" in value) {
      const values = ((value.arrayValue as Json).values as Json[]) ?? [];
      w.len(5, message((inner) => values.forEach((item) => inner.len(1, pbAny(item)))));
    } else if ("kvlistValue" in value) {
      const values = ((value.kvlistValue as Json).values as Json[]) ?? [];
      w.len(6, message((inner) => values.forEach((item) => inner.len(1, pbKeyValue(item)))));
    } else if ("bytesValue" in value) w.len(7, [...atob(value.bytesValue as string)].map((char) => char.charCodeAt(0)));
  });
}

const pbKeyValue = (pair: Json) =>
  message((w) => {
    w.string(1, pair.key as string);
    w.len(2, pbAny(pair.value as Json));
  });

/** The protobuf `ExportLogsServiceRequest` for an OTLP JSON logs request. */
export function logsProtobuf(request: Json): Uint8Array {
  const bytes = message((root) => {
    for (const resourceLogs of request.resourceLogs as Json[]) {
      root.len(
        1,
        message((rl) => {
          const resource = resourceLogs.resource as Json | undefined;
          for (const scope of (resourceLogs.scopeLogs as Json[]) ?? []) {
            rl.len(
              2,
              message((sl) => {
                for (const record of (scope.logRecords as Json[]) ?? []) {
                  sl.len(
                    2,
                    message((lr) => {
                      if (record.timeUnixNano !== undefined) lr.fixed64(1, BigInt(record.timeUnixNano as string));
                      if (record.body !== undefined) lr.len(5, pbAny(record.body as Json));
                      for (const pair of (record.attributes as Json[]) ?? []) lr.len(6, pbKeyValue(pair));
                      if (record.eventName !== undefined) lr.string(12, record.eventName as string);
                    }),
                  );
                }
              }),
            );
          }
          // The resource after its scopes, as an encoder may write it.
          if (resource) rl.len(1, message((r) => ((resource.attributes as Json[]) ?? []).forEach((pair) => r.len(1, pbKeyValue(pair)))));
        }),
      );
    }
  });
  return new Uint8Array(bytes);
}

/** A protobuf `ExportMetricsServiceRequest` with one sum metric of `points` data points. */
export function metricsProtobuf(points: number): Uint8Array {
  const point = message((p) => p.double(4, 1.5));
  const sum = message((s) => {
    for (let index = 0; index < points; index += 1) s.len(1, point);
  });
  const metric = message((m) => {
    m.string(1, "claude_code.token.usage");
    m.len(7, sum);
  });
  const scope = message((s) => s.len(2, metric));
  const resourceMetrics = message((r) => r.len(2, scope));
  return new Uint8Array(message((root) => root.len(1, resourceMetrics)));
}

export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
