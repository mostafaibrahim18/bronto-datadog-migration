// Parity gate, logs: per-service log counts in Datadog and Bronto over the
// same closed window.
//
//   node parity/compare-logs.mjs [--minutes=10] [--lag=5] [--tolerance=5]
//
// Datadog counts come from the Logs Analytics API (indexed logs). The script
// first checks that no index has an enabled exclusion filter, because only
// then do indexed logs equal ingested logs. Bronto counts come from its
// /search API over the otel-demo collection, grouped by the service tag.

import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  loadEnv, parseArgs, timeWindow, httpJson, ddBase, ddHeaders,
  brontoGroupedCount, compare, applyAliases, formatTable, saveResult,
} from "./lib.mjs";

export const NAMESPACE = "otel-demo";

// The Collector's own logs: Datadog takes the service from the pod label
// (otel-collector-agent), Bronto from the log's service field, which the
// Agent fills with the image name. Same logs, two names.
export const DEFAULT_ALIASES = { "otel-collector-agent": "opentelemetry-collector-contrib" };

export function enabledExclusions(indexesResp) {
  const out = [];
  for (const idx of (indexesResp && indexesResp.indexes) || []) {
    for (const f of idx.exclusion_filters || []) {
      if (f.is_enabled) out.push(`${idx.name}: ${f.name}`);
    }
  }
  return out;
}

export function ddLogBuckets(resp) {
  const out = {};
  for (const b of (resp && resp.data && resp.data.buckets) || []) {
    const name = b.by && b.by.service;
    if (!name) continue;
    out[name] = (out[name] || 0) + Number((b.computes && b.computes.c0) || 0);
  }
  return out;
}

export async function datadogLogCounts(env, fetchImpl, win) {
  return ddLogBuckets(await httpJson(fetchImpl, `${ddBase(env)}/api/v2/logs/analytics/aggregate`, {
    method: "POST",
    headers: ddHeaders(env),
    body: {
      compute: [{ aggregation: "count" }],
      filter: { from: String(win.fromMs), to: String(win.toMs), query: `kube_namespace:${NAMESPACE}`, indexes: ["*"] },
      group_by: [{ facet: "service", limit: 100 }],
    },
  }));
}

export async function brontoLogCounts(env, fetchImpl, win) {
  return brontoGroupedCount(env, fetchImpl, {
    fromExpr: `"collection" = '${NAMESPACE}'`,
    group: "Log:service",
    win,
  });
}

export async function run(env, opts, fetchImpl = fetch, now = Date.now()) {
  const win = timeWindow(opts, now);
  const indexes = await httpJson(fetchImpl, `${ddBase(env)}/api/v1/logs/config/indexes`, { headers: ddHeaders(env) });
  const exclusions = enabledExclusions(indexes);
  const aliases = { ...DEFAULT_ALIASES, ...(opts.aliases || {}) };
  const [dd, br] = await Promise.all([datadogLogCounts(env, fetchImpl, win), brontoLogCounts(env, fetchImpl, win)]);
  return { kind: "logs", window: win, tolerancePct: opts.tolerance, minDiff: opts.minDiff ?? 0, aliases, exclusions,
    ...compare(applyAliases(dd, aliases), br, opts.tolerance, opts.minDiff ?? 0) };
}

async function main() {
  const env = loadEnv();
  const opts = parseArgs(process.argv.slice(2));
  const res = await run(env, opts);
  if (res.exclusions.length) {
    console.log(`Warning: Datadog exclusion filters are on (${res.exclusions.join(", ")}). Indexed counts will be below ingested counts.\n`);
  }
  console.log(formatTable(`Log parity, namespace ${NAMESPACE}`, res, res.window, opts.tolerance, res.minDiff, res.aliases));
  console.log(`\nSaved ${path.relative(process.cwd(), saveResult("logs", res))}`);
  process.exit(res.pass ? 0 : 2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
