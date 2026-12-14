// Make Datadog index every span from this cluster for the parity gate.
//
//   node scripts/datadog-retention.mjs enable    # add a 100% retention filter for env:bronto-cutover
//   node scripts/datadog-retention.mjs status    # show it and when it started
//   node scripts/datadog-retention.mjs disable   # remove it after the cutover
//
// By default Datadog ingests every span but indexes only a sample, so an
// exact span count needs a retention filter at rate 1.0. It applies to spans
// that arrive after it is created; compare windows that start later.

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseEnv } from "./secrets.mjs";

export const FILTER_NAME = "[cutover] index every span";
export const FILTER_QUERY = "env:bronto-cutover";
const PATH = "/api/v2/apm/config/retention-filters";

export function filterBody() {
  return {
    data: {
      type: "apm_retention_filter",
      attributes: {
        name: FILTER_NAME,
        enabled: true,
        filter: { query: FILTER_QUERY },
        filter_type: "spans-sampling-processor",
        rate: 1.0,
        trace_rate: 1.0,
      },
    },
  };
}

// created_at comes back as epoch seconds or milliseconds.
export function toMs(t) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

export function findFilter(listResp) {
  const f = ((listResp && listResp.data) || []).find((x) => x.attributes && x.attributes.name === FILTER_NAME);
  if (!f) return null;
  return { id: f.id, enabled: !!f.attributes.enabled, rate: f.attributes.rate, query: f.attributes.filter && f.attributes.filter.query, createdAtMs: toMs(f.attributes.created_at) };
}

export function makeClient(env, fetchImpl = fetch) {
  const base = `https://api.${env.DD_SITE || "datadoghq.com"}`;
  const headers = { "DD-API-KEY": env.DD_API_KEY, "DD-APPLICATION-KEY": env.DD_APP_KEY, "Content-Type": "application/json" };
  async function call(method, p, body) {
    const res = await fetchImpl(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${data && data.errors ? [].concat(data.errors).map((e) => e.detail || e.title || e).join("; ") : text}`);
    return data;
  }
  return {
    list: () => call("GET", PATH),
    create: () => call("POST", PATH, filterBody()),
    remove: (id) => call("DELETE", `${PATH}/${id}`),
  };
}

export async function status(client) {
  return findFilter(await client.list());
}

export async function enable(client) {
  const existing = await status(client);
  if (existing) return { action: "exists", filter: existing };
  const created = await client.create();
  return { action: "created", filter: { id: created.data.id, enabled: true, rate: 1, query: FILTER_QUERY, createdAtMs: toMs(created.data.attributes && created.data.attributes.created_at) || Date.now() } };
}

export async function disable(client) {
  const existing = await status(client);
  if (!existing) return { action: "absent" };
  await client.remove(existing.id);
  return { action: "removed", filter: existing };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = path.join(root, ".env");
  if (!existsSync(envPath)) throw new Error("No .env found. Copy .env.example to .env and fill it in.");
  const env = parseEnv(readFileSync(envPath, "utf8"));
  for (const k of ["DD_API_KEY", "DD_APP_KEY"]) if (!env[k] || env[k].startsWith("your-")) throw new Error(`${k} is missing in .env`);
  const client = makeClient(env);
  const cmd = process.argv[2];
  const when = (f) => (f && f.createdAtMs ? new Date(f.createdAtMs).toISOString() : "unknown");
  if (cmd === "enable") {
    const r = await enable(client);
    console.log(r.action === "created" ? `Created "${FILTER_NAME}" (${FILTER_QUERY}, rate 1.0) at ${when(r.filter)}.` : `"${FILTER_NAME}" already exists since ${when(r.filter)}.`);
    console.log("Spans arriving from now on are all indexed. Compare a window that starts after this time.");
  } else if (cmd === "status") {
    const f = await status(client);
    console.log(f ? `"${FILTER_NAME}": ${f.enabled ? "enabled" : "disabled"}, rate ${f.rate}, query ${f.query}, since ${when(f)}` : "No cutover retention filter.");
  } else if (cmd === "disable") {
    const r = await disable(client);
    console.log(r.action === "removed" ? `Removed "${FILTER_NAME}".` : "No cutover retention filter to remove.");
  } else {
    console.log("Usage: node scripts/datadog-retention.mjs enable | status | disable");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
