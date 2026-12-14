// Parity gate, traces: per-service span counts in Datadog and Bronto over the
// same closed window.
//
//   node parity/compare-spans.mjs [--minutes=10] [--lag=5] [--tolerance=5] [--source=indexed|usage]
//
// Datadog (default, --source=indexed): exact counts from the Spans Analytics
// API. Datadog indexes only a sample of spans by default, so first run
//   node scripts/datadog-retention.mjs enable
// and compare a window that starts after the filter was created.
// Datadog (--source=usage): the ingested-spans usage metric. It needs no
// setup but it is an estimate, bucketed by arrival time, so single services
// drift over short windows.
// Bronto: its /search API over the traces source, filtered to this cluster's
// deployment.environment.name so other sources with the same service names
// are left out.

import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  loadEnv, parseArgs, timeWindow, httpJson, ddBase, ddHeaders, ddMetricTotals,
  brontoGroupedCount, compare, applyAliases, formatTable, saveResult,
} from "./lib.mjs";
import { makeClient as retentionClient, status as retentionStatus } from "../scripts/datadog-retention.mjs";

export const ENVIRONMENT = "bronto-cutover";
export const DD_QUERY = `sum:datadog.estimated_usage.apm.ingested_spans{env:${ENVIRONMENT}} by {service}.as_count().rollup(sum, 60)`;

export function parseSource(argv) {
  const a = argv.find((x) => x.startsWith("--source="));
  const v = a ? a.split("=")[1] : "indexed";
  if (!["indexed", "usage"].includes(v)) throw new Error("--source must be indexed or usage");
  return v;
}

export function ddSpanBuckets(resp) {
  const out = {};
  for (const b of (resp && resp.data) || []) {
    const attrs = b.attributes || {};
    const name = attrs.by && attrs.by.service;
    if (!name) continue;
    const c = (attrs.compute || attrs.computes || {}).c0;
    out[name] = (out[name] || 0) + Number(c || 0);
  }
  return out;
}

export function spansAggregateBody(win) {
  return {
    data: {
      type: "aggregate_request",
      attributes: {
        compute: [{ aggregation: "count", type: "total" }],
        filter: { from: String(win.fromMs), to: String(win.toMs), query: `env:${ENVIRONMENT}` },
        group_by: [{ facet: "service", limit: 100 }],
      },
    },
  };
}

export async function datadogIndexedSpanCounts(env, fetchImpl, win) {
  return ddSpanBuckets(await httpJson(fetchImpl, `${ddBase(env)}/api/v2/spans/analytics/aggregate`, {
    method: "POST", headers: ddHeaders(env), body: spansAggregateBody(win),
  }));
}

export async function datadogUsageSpanCounts(env, fetchImpl, win) {
  return ddMetricTotals(env, fetchImpl, DD_QUERY, win, "service");
}

export async function brontoSpanCounts(env, fetchImpl, win) {
  return brontoGroupedCount(env, fetchImpl, {
    fromExpr: "logset = '.traces'",
    where: `"Resource:deployment.environment.name" = '${ENVIRONMENT}'`,
    group: "Resource:service.name",
    win,
  });
}

// Indexed counts are only complete for spans that arrived after the 100%
// retention filter was created.
export function retentionProblem(filter, win) {
  if (!filter) return "No cutover retention filter. Run: node scripts/datadog-retention.mjs enable";
  if (!filter.enabled || Number(filter.rate) < 1) return "The cutover retention filter is not enabled at rate 1.0.";
  if (filter.createdAtMs && filter.createdAtMs > win.fromMs) {
    return `The window starts before the retention filter (created ${new Date(filter.createdAtMs).toISOString()}). Wait, or use a later window.`;
  }
  return null;
}

export async function run(env, opts, fetchImpl = fetch, now = Date.now()) {
  const win = timeWindow(opts, now);
  const source = opts.source || "indexed";
  let problem = null;
  if (source === "indexed") problem = retentionProblem(await retentionStatus(retentionClient(env, fetchImpl)), win);
  const ddFn = source === "indexed" ? datadogIndexedSpanCounts : datadogUsageSpanCounts;
  const [dd, br] = await Promise.all([ddFn(env, fetchImpl, win), brontoSpanCounts(env, fetchImpl, win)]);
  const aliases = opts.aliases || {};
  return { kind: "spans", source, problem, window: win, tolerancePct: opts.tolerance, minDiff: opts.minDiff ?? 0, aliases,
    ...compare(applyAliases(dd, aliases), br, opts.tolerance, opts.minDiff ?? 0) };
}

async function main() {
  const env = loadEnv();
  const argv = process.argv.slice(2);
  const opts = { ...parseArgs(argv), source: parseSource(argv) };
  const res = await run(env, opts);
  if (res.problem) console.log(`Warning: ${res.problem}\n`);
  console.log(formatTable(`Span parity, env ${ENVIRONMENT} (Datadog ${res.source} spans)`, res, res.window, opts.tolerance, res.minDiff, res.aliases));
  console.log(`\nSaved ${path.relative(process.cwd(), saveResult("spans", res))}`);
  process.exit(res.pass && !res.problem ? 0 : 2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
