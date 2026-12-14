// Shared helpers for the parity gate: one fixed time window, the same
// question asked of Datadog and Bronto, and a side-by-side comparison.

import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseEnv } from "../scripts/secrets.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function loadEnv() {
  const p = path.join(ROOT, ".env");
  if (!existsSync(p)) throw new Error("No .env found. Copy .env.example to .env and fill it in.");
  const env = parseEnv(readFileSync(p, "utf8"));
  for (const k of ["DD_API_KEY", "DD_APP_KEY", "BRONTO_SCRIPTS_API_KEY"]) {
    if (!env[k] || env[k].startsWith("your-")) throw new Error(`${k} is missing in .env`);
  }
  return env;
}

export function parseArgs(argv) {
  const get = (name, dflt) => {
    const a = argv.find((x) => x.startsWith(`--${name}=`));
    return a ? Number(a.split("=")[1]) : dflt;
  };
  const opts = { minutes: get("minutes", 10), lag: get("lag", 5), tolerance: get("tolerance", 5), minDiff: get("min-diff", 3) };
  for (const [k, v] of Object.entries(opts)) {
    if (!Number.isFinite(v) || v < 0) throw new Error(`--${k === "minDiff" ? "min-diff" : k} must be a number >= 0`);
  }
  if (opts.minutes === 0) throw new Error("--minutes must be above 0");
  // --alias=datadogName=brontoName, repeatable: the same service under two names.
  opts.aliases = {};
  for (const a of argv.filter((x) => x.startsWith("--alias="))) {
    const [dd, br] = a.slice("--alias=".length).split("=");
    if (!dd || !br) throw new Error("--alias must look like --alias=datadogName=brontoName");
    opts.aliases[dd] = br;
  }
  return opts;
}

// Rename Datadog's names to Bronto's where the same service has two names.
export function applyAliases(counts, aliases = {}) {
  const out = {};
  for (const [name, n] of Object.entries(counts)) {
    const to = aliases[name] || name;
    out[to] = (out[to] || 0) + n;
  }
  return out;
}

// A closed window that ended `lag` minutes ago, so late data has landed in both tools.
export function timeWindow({ minutes, lag }, now = Date.now()) {
  const minute = 60_000;
  const to = Math.floor((now - lag * minute) / minute) * minute;
  return { fromMs: to - minutes * minute, toMs: to };
}

export async function httpJson(fetchImpl, url, { method = "GET", headers = {}, body } = {}) {
  const res = await fetchImpl(url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const why = data && data.errors ? [].concat(data.errors).join("; ") : typeof data === "string" ? data : JSON.stringify(data);
    throw new Error(`${method} ${url} -> ${res.status}: ${why}`);
  }
  return data;
}

// ---------- Bronto ----------

export function brontoBase(env) {
  return `https://api.${env.BRONTO_REGION || "us"}.bronto.io`;
}

// A group comes back as a list, a map, or a bracketed string like "[payment]".
export function groupName(g) {
  if (Array.isArray(g)) return g.map(String).join(", ");
  if (g && typeof g === "object") return Object.keys(g).sort().map((k) => String(g[k])).join(", ");
  if (typeof g === "string") return g.trim().replace(/^\[|\]$/g, "").trim();
  return g == null ? "" : String(g);
}

// Grouped /search results carry the number under "value"; result rows key it
// by the aggregate expression instead.
export function brontoCounts(resp, select = "count(*)") {
  const rows = (resp && (resp.groups && resp.groups.length ? resp.groups : resp.result)) || [];
  const out = {};
  for (const row of rows) {
    const name = groupName(row.group);
    if (!name || name === "null") continue;
    const v = row[select] ?? row.value ?? row.count;
    out[name] = (out[name] || 0) + Number(v || 0);
  }
  return out;
}

export async function brontoGroupedCount(env, fetchImpl, { fromExpr, where, group, win }) {
  const body = {
    from_expr: fromExpr,
    from_ts: win.fromMs,
    to_ts: win.toMs,
    select: ["count(*)"],
    groups: [group],
    limit: 500,
  };
  if (where) body.where = where;
  const resp = await httpJson(fetchImpl, `${brontoBase(env)}/search`, {
    method: "POST",
    headers: { "X-BRONTO-API-KEY": env.BRONTO_SCRIPTS_API_KEY },
    body,
  });
  return brontoCounts(resp);
}

// ---------- Datadog ----------

export function ddBase(env) {
  return `https://api.${env.DD_SITE || "datadoghq.com"}`;
}

export function ddHeaders(env) {
  return { "DD-API-KEY": env.DD_API_KEY, "DD-APPLICATION-KEY": env.DD_APP_KEY };
}

// Sum every point of every series in a v1 metrics query, per tag value.
export function seriesTotals(resp, tagKey) {
  const out = {};
  for (const s of (resp && resp.series) || []) {
    const tag = (s.tag_set || []).find((t) => t.startsWith(`${tagKey}:`));
    const name = tag ? tag.slice(tagKey.length + 1) : s.scope;
    const total = (s.pointlist || []).reduce((a, p) => a + (p && p[1] != null ? Number(p[1]) : 0), 0);
    out[name] = (out[name] || 0) + total;
  }
  return out;
}

export async function ddMetricTotals(env, fetchImpl, query, win, tagKey) {
  const url = `${ddBase(env)}/api/v1/query?from=${Math.floor(win.fromMs / 1000)}&to=${Math.floor(win.toMs / 1000)}&query=${encodeURIComponent(query)}`;
  return seriesTotals(await httpJson(fetchImpl, url, { headers: ddHeaders(env) }), tagKey);
}

// ---------- comparison ----------

export function compare(dd, br, tolerancePct, minDiff = 0) {
  const names = [...new Set([...Object.keys(dd), ...Object.keys(br)])].sort();
  const rows = names.map((name) => {
    const d = Math.round(dd[name] || 0);
    const b = Math.round(br[name] || 0);
    const base = Math.max(d, b);
    const diffPct = base === 0 ? 0 : (Math.abs(d - b) / base) * 100;
    // A service passes when it is within the % tolerance, or off by no more
    // than minDiff events (small services are dominated by window-edge noise).
    const ok = diffPct <= tolerancePct || Math.abs(d - b) <= minDiff;
    return { name, datadog: d, bronto: b, diff: d - b, diffPct: Math.round(diffPct * 10) / 10, ok };
  });
  const totalD = rows.reduce((a, r) => a + r.datadog, 0);
  const totalB = rows.reduce((a, r) => a + r.bronto, 0);
  const totalDiff = Math.max(totalD, totalB) === 0 ? 0 : (Math.abs(totalD - totalB) / Math.max(totalD, totalB)) * 100;
  return {
    rows,
    total: { datadog: totalD, bronto: totalB, diffPct: Math.round(totalDiff * 10) / 10 },
    pass: totalDiff <= tolerancePct && rows.every((r) => r.ok),
  };
}

export function formatTable(title, result, win, tolerancePct, minDiff = 0, aliases = {}) {
  const w = Math.max(8, ...result.rows.map((r) => r.name.length));
  const line = (a, b, c, d, e) => `${a.padEnd(w)}  ${b.padStart(9)}  ${c.padStart(9)}  ${d.padStart(7)}  ${e}`;
  const out = [
    `${title}`,
    `Window: ${new Date(win.fromMs).toISOString()} to ${new Date(win.toMs).toISOString()} (tolerance ${tolerancePct}% or ${minDiff} events)`,
    ...Object.entries(aliases).map(([d, b]) => `Same service, two names: Datadog "${d}" = Bronto "${b}"`),
    "",
    line("service", "Datadog", "Bronto", "diff", ""),
    ...result.rows.map((r) => line(r.name, String(r.datadog), String(r.bronto), `${r.diffPct}%`, r.ok ? "" : "<-- over tolerance")),
    line("TOTAL", String(result.total.datadog), String(result.total.bronto), `${result.total.diffPct}%`, ""),
    "",
    result.pass ? "PARITY: PASS" : "PARITY: FAIL",
  ];
  return out.join("\n");
}

export function saveResult(kind, payload, now = new Date()) {
  const dir = path.join(ROOT, "parity", "results");
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${kind}-${stamp}.json`);
  writeFileSync(file, JSON.stringify(payload, null, 2) + "\n");
  return file;
}
