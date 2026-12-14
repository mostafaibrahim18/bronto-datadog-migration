// After a switch-off: does Bronto still receive every service it received
// during the parity gate, and has Datadog stopped receiving?
//
//   node parity/after-switch.mjs --signal=logs   [--minutes=10] [--lag=5] [--baseline=parity/results/logs-....json]
//   node parity/after-switch.mjs --signal=spans  [...]
//
// "Before" is Bronto's count per service in the newest parity result of that
// kind (the baseline). "Now" is Bronto's count over a fresh closed window.
// A service that had data before and has none now is MISSING, a blind spot.
// Run it once the whole window falls after the switch (by default 15 minutes
// later), or pass a shorter --minutes and --lag.

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadEnv, parseArgs, timeWindow, brontoGroupedCount, ROOT, saveResult } from "./lib.mjs";
import { datadogLogCounts, NAMESPACE } from "./compare-logs.mjs";
import { brontoSpanCounts, datadogUsageSpanCounts } from "./compare-spans.mjs";

// The Collector's own logs: the Agent shipped them, the Collector does not
// tail its own files (it would read back its own debug output).
export const EXPECTED_GONE = { logs: ["opentelemetry-collector-contrib"], spans: [] };

export function parseSignal(argv) {
  const a = argv.find((x) => x.startsWith("--signal="));
  const v = a ? a.split("=")[1] : "";
  if (!["logs", "spans"].includes(v)) throw new Error("--signal must be logs or spans");
  return v;
}

export function newestBaseline(kind, dir = path.join(ROOT, "parity", "results")) {
  const files = readdirSync(dir).filter((f) => f.startsWith(`${kind}-`) && f.endsWith(".json")).sort();
  if (!files.length) throw new Error(`No ${kind} parity result in parity/results. Run parity/compare-${kind}.mjs before the switch.`);
  return path.join(dir, files[files.length - 1]);
}

export function baselineCounts(result) {
  const out = {};
  for (const r of result.rows || []) out[r.name] = Number(r.bronto || 0);
  return out;
}

function sumInto(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] || 0) + v;
  return out;
}

// Agent-shipped logs carry the service as Log:service; Collector-shipped logs
// carry it as Resource:service.name. A log has one or the other, so the sum
// counts each line once, before, during and after the switch.
export async function brontoLogCountsAnyShipper(env, fetchImpl, win) {
  const fromExpr = `"collection" = '${NAMESPACE}'`;
  const [agent, collector] = await Promise.all([
    brontoGroupedCount(env, fetchImpl, { fromExpr, group: "Log:service", win }),
    brontoGroupedCount(env, fetchImpl, { fromExpr, group: "Resource:service.name", win }),
  ]);
  return sumInto(agent, collector);
}

export function evaluate(before, now, datadogNow, expectedGone = []) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(now)])].sort();
  const rows = names.map((name) => {
    const b = Math.round(before[name] || 0);
    const n = Math.round(now[name] || 0);
    let status = "ok";
    if (b > 0 && n === 0) status = expectedGone.includes(name) ? "gone (expected)" : "MISSING";
    else if (b === 0 && n > 0) status = "new";
    return { name, before: b, now: n, datadogNow: Math.round(datadogNow[name] || 0), status };
  });
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  return {
    rows,
    total: { before: sum("before"), now: sum("now"), datadogNow: sum("datadogNow") },
    missing: rows.filter((r) => r.status === "MISSING").map((r) => r.name),
    pass: rows.every((r) => r.status !== "MISSING"),
  };
}

export function formatAfter(title, res) {
  const w = Math.max(8, ...res.rows.map((r) => r.name.length));
  const line = (a, b, c, d, e) => `${a.padEnd(w)}  ${b.padStart(13)}  ${c.padStart(11)}  ${d.padStart(12)}  ${e}`;
  return [
    title,
    `Before: ${res.baseline}`,
    `Now:    ${new Date(res.window.fromMs).toISOString()} to ${new Date(res.window.toMs).toISOString()}`,
    "",
    line("service", "Bronto before", "Bronto now", "Datadog now", ""),
    ...res.rows.map((r) => line(r.name, String(r.before), String(r.now), String(r.datadogNow), r.status === "ok" ? "" : r.status)),
    line("TOTAL", String(res.total.before), String(res.total.now), String(res.total.datadogNow), ""),
    "",
    res.pass ? "NO BLIND SPOT: every service still reaches Bronto" : `BLIND SPOT: ${res.missing.join(", ")} stopped reaching Bronto`,
  ].join("\n");
}

export async function run(env, opts, fetchImpl = fetch, now = Date.now()) {
  const win = timeWindow(opts, now);
  const baselineFile = opts.baseline || newestBaseline(opts.signal);
  const before = baselineCounts(JSON.parse(readFileSync(baselineFile, "utf8")));
  const [brNow, ddNow] = opts.signal === "logs"
    ? await Promise.all([brontoLogCountsAnyShipper(env, fetchImpl, win), datadogLogCounts(env, fetchImpl, win)])
    : await Promise.all([brontoSpanCounts(env, fetchImpl, win), datadogUsageSpanCounts(env, fetchImpl, win)]);
  return { kind: `after-${opts.signal}`, baseline: path.relative(ROOT, baselineFile).split(path.sep).join("/"), window: win,
    ...evaluate(before, brNow, ddNow, EXPECTED_GONE[opts.signal]) };
}

async function main() {
  const env = loadEnv();
  const argv = process.argv.slice(2);
  const b = argv.find((x) => x.startsWith("--baseline="));
  const opts = { ...parseArgs(argv), signal: parseSignal(argv), baseline: b ? path.resolve(b.split("=")[1]) : null };
  const res = await run(env, opts);
  console.log(formatAfter(`After the switch-off: ${opts.signal}`, res));
  console.log(`\nSaved ${path.relative(process.cwd(), saveResult(res.kind, res))}`);
  process.exit(res.pass ? 0 : 2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
