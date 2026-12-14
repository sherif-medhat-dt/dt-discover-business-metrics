import { queryExecutionClient } from "@dynatrace-sdk/client-query";

export interface RaSample {
  value: string;
  traceId: string;
  spanName: string;
  httpMethod: string;
  timestamp: string;
}

export interface RaRecord {
  id: string;
  name: string;
  dataType: string;
  samples: RaSample[];
  occurrences: number;
  captureMethod: string;
}

export interface RequestAttributeResult {
  records: RaRecord[];
  fromTime: string;
  debug?: string;
}

const RA_PREFIX = "request_attribute.";

function inferDataType(values: string[]): string {
  if (values.length === 0) return "STRING";
  const n = Number(values[0]);
  if (!isNaN(n) && values[0].trim() !== "") return "DOUBLE";
  if (values[0].toLowerCase() === "true" || values[0].toLowerCase() === "false") return "BOOLEAN";
  return "STRING";
}

function toHex(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    if (typeof obj.value === "string") return obj.value;
    if (typeof obj.hex === "string") return obj.hex;
    if (typeof obj.id === "string") return obj.id;
  }
  return String(v);
}

function findRaFields(records: Record<string, unknown>[]): string[] {
  const names = new Set<string>();
  for (const rec of records) {
    for (const k of Object.keys(rec)) {
      if (k.startsWith(RA_PREFIX)) names.add(k);
    }
  }
  return Array.from(names);
}

export default async function (params?: { fromTime?: string }): Promise<RequestAttributeResult> {
  const fromTime = params?.fromTime ?? "now()-1h";
  const errors: string[] = [];

  // ── Phase 1: discover RA field names with a raw small scan ───────────────
  // Scan server spans WITHOUT fieldsKeep so all dynamic RA fields are visible.
  // Start with a small sample; widen once if nothing found.
  // Payload: 1K × ~60 fields × ~100 bytes ≈ 6 MB, 5K × ~60 fields ≈ 30 MB — both fine.
  let raFieldNames: string[] = [];
  let discoveryScanned = 0;

  for (const sampleSize of [1000, 5000, 20000]) {
    if (raFieldNames.length > 0) break;
    try {
      const disc = await queryExecutionClient.queryExecute({
        body: {
          query: [
            `fetch spans, from:${fromTime}`,
            `| filter span.kind == "server"`,
            `| limit ${sampleSize}`,
          ].join("\n"),
          requestTimeoutMilliseconds: 10000,
          maxResultRecords: sampleSize,
        },
      });
      const recs = (disc.result?.records ?? []) as Record<string, unknown>[];
      discoveryScanned += recs.length;
      raFieldNames = findRaFields(recs);
    } catch (e) {
      errors.push(`disc(${sampleSize}):` + (e instanceof Error ? e.message : String(e)));
      break;
    }
  }

  if (raFieldNames.length === 0) {
    return {
      records: [],
      fromTime,
      debug: `discoveryScanned=${discoveryScanned} | raFound=0 | noRaFields | fromTime=${fromTime}${errors.length ? " | errors=" + errors.join(",") : ""}`,
    };
  }

  // ── Phase 2: targeted scan — only RA-bearing spans, minimal fields ────────
  // Filter to spans that carry at least one RA field, select only what we need
  // (tiny payload), join capture method via lookup.
  const raFilter = raFieldNames.map((f) => `isNotNull(\`${f}\`)`).join(" OR ");
  const raFieldsSel = raFieldNames.map((f) => `\`${f}\``).join(", ");

  const mainQuery = [
    `fetch spans, from:${fromTime}`,
    `| filter span.kind == "server"`,
    `| filter ${raFilter}`,
    `| lookup [`,
    `    fetch spans, from:${fromTime}`,
    `    | filter span.kind == "internal"`,
    `      AND isNotNull(code.namespace) AND isNotNull(code.function)`,
    `      AND span.name == concat(code.namespace, ".", code.function)`,
    `      AND contains(code.namespace, ".")`,
    `      AND not(startsWith(code.namespace, "org.springframework"))`,
    `      AND not(startsWith(code.namespace, "org.apache"))`,
    `      AND not(startsWith(code.namespace, "java."))`,
    `      AND not(startsWith(code.namespace, "javax."))`,
    `      AND not(startsWith(code.namespace, "sun."))`,
    `    | fields trace.id, code.namespace, code.function`,
    `    | limit 50000`,
    `  ], sourceField:trace.id, lookupField:trace.id, prefix:"capture."`,
    `| fieldsKeep trace.id, span.name, endpoint.name, http.request.method, start_time, capture.code.namespace, capture.code.function, ${raFieldsSel}`,
    `| limit 10000`,
  ].join("\n");

  const spanMap = new Map<
    string,
    { samples: RaSample[]; valuesSet: Set<string>; count: number; captureMethod: string }
  >();

  let mainScanned = 0;

  try {
    const main = await queryExecutionClient.queryExecute({
      body: {
        query: mainQuery,
        requestTimeoutMilliseconds: 20000,
        maxResultRecords: 10000,
      },
    });

    const records = (main.result?.records ?? []) as Record<string, unknown>[];
    mainScanned = records.length;

    for (const rec of records) {
      const traceId = toHex(rec["trace.id"] ?? "");
      const spanName = String(rec["span.name"] ?? rec["endpoint.name"] ?? "");
      const httpMethod = String(rec["http.request.method"] ?? rec["http.method"] ?? "");
      const tsRaw = rec["start_time"] ?? rec["timestamp"] ?? "";
      const timestamp = tsRaw ? String(tsRaw) : "";

      const captureNs = String(rec["capture.code.namespace"] ?? "");
      const captureFn = String(rec["capture.code.function"] ?? "");
      const captureMethod =
        captureNs && captureFn ? `${captureNs}.${captureFn}` : captureNs || captureFn;

      for (const [k, v] of Object.entries(rec)) {
        if (!k.startsWith(RA_PREFIX) || v === null || v === undefined || v === "") continue;
        const name = k.slice(RA_PREFIX.length);

        const entry = spanMap.get(name) ?? {
          samples: [],
          valuesSet: new Set<string>(),
          count: 0,
          captureMethod: "",
        };
        entry.count++;
        if (!entry.captureMethod && captureMethod) entry.captureMethod = captureMethod;

        const strVal = String(v).slice(0, 120);
        if (entry.samples.length < 5) {
          entry.samples.push({ value: strVal, traceId, spanName, httpMethod, timestamp });
        }
        entry.valuesSet.add(strVal);
        spanMap.set(name, entry);
      }
    }
  } catch (e) {
    errors.push("main:" + (e instanceof Error ? e.message : String(e)));
  }

  const records: RaRecord[] = Array.from(spanMap.entries()).map(([name, entry]) => ({
    id: name,
    name,
    dataType: inferDataType(Array.from(entry.valuesSet)),
    samples: entry.samples,
    occurrences: entry.count,
    captureMethod: entry.captureMethod,
  }));

  records.sort((a, b) => b.occurrences - a.occurrences);

  const debugInfo = `discoveryScanned=${discoveryScanned} | mainScanned=${mainScanned} | raFound=${records.length} | fromTime=${fromTime}${errors.length ? " | errors=" + errors.join(",") : ""}`;

  return { records, fromTime, debug: debugInfo };
}
