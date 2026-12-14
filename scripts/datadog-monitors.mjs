// Datadog side of the monitor migration.
//
//   node scripts/datadog-monitors.mjs discover   # list checkout's APM trace metrics
//   node scripts/datadog-monitors.mjs create     # create the starting monitors (skips existing ones)
//   node scripts/datadog-monitors.mjs export     # save every [cutover] monitor to monitors/datadog-export/
//   node scripts/datadog-monitors.mjs mute       # silence them with one downtime, before the switch-off
//   node scripts/datadog-monitors.mjs unmute     # cancel that downtime (rollback)
//
// Reads DD_SITE, DD_API_KEY and DD_APP_KEY from .env. Every monitor it creates
// is tagged cutover:bronto, so export and later clean-up find exactly these.

import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseEnv } from "./secrets.mjs";

export const TAGS = ["cutover:bronto", "env:bronto-cutover"];
export const NAME_PREFIX = "[cutover]";

export function apiBase(site) {
  return `https://api.${site || "datadoghq.com"}`;
}

export function slug(name) {
  return name.replace(NAME_PREFIX, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Datadog APM writes latency to trace.<operation> and counts to
// trace.<operation>.hits / .errors / .apdex... The bare name is the latency
// distribution we alert on. Prefer server-side operations.
export function pickApmMetric(names) {
  const suffixes = /\.(hits|errors|apdex|duration|hits\.by_http_status|errors\.by_http_status)(\.|$)/;
  const latency = names.filter((n) => n.startsWith("trace.") && !suffixes.test(n));
  return latency.find((n) => /server/.test(n)) || latency[0] || null;
}

export function fillTemplate(monitor, vars) {
  const text = JSON.stringify(monitor).replace(/\{\{(\w+)\}\}/g, (m, k) => {
    if (!(k in vars) || !vars[k]) throw new Error(`No value for {{${k}}} in "${monitor.name}"`);
    return vars[k];
  });
  return JSON.parse(text);
}

export const DOWNTIME_MESSAGE = "[cutover] Datadog switched off; the Bronto monitors are live.";

// One downtime for every monitor tagged cutover:bronto. No schedule means it
// starts now and runs until it is canceled.
export function downtimeBody() {
  return {
    data: {
      type: "downtime",
      attributes: {
        scope: "*",
        monitor_identifier: { monitor_tags: ["cutover:bronto"] },
        message: DOWNTIME_MESSAGE,
      },
    },
  };
}

// Active or scheduled downtimes this script created.
export function ourDowntimes(listResp) {
  return ((listResp && listResp.data) || []).filter((d) => {
    const a = d.attributes || {};
    return a.message === DOWNTIME_MESSAGE && !a.canceled && ["active", "scheduled"].includes(a.status);
  });
}

export function withTags(monitor) {
  return { ...monitor, tags: [...new Set([...(monitor.tags || []), ...TAGS])] };
}

// Keep what defines the monitor; drop ids, timestamps and live state.
export function cleanForExport(m) {
  const { id, name, type, query, message, options, priority, tags } = m;
  const { silenced, ...opts } = options || {};
  return { datadog_id: id, name, type, query, message, options: opts, priority, tags };
}

export function makeClient({ site, apiKey, appKey, fetchImpl = fetch }) {
  const base = apiBase(site);
  async function call(method, p, body) {
    const res = await fetchImpl(`${base}${p}`, {
      method,
      headers: { "DD-API-KEY": apiKey, "DD-APPLICATION-KEY": appKey, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const why = data && data.errors ? data.errors.join("; ") : text;
      throw new Error(`${method} ${p} -> ${res.status}: ${why}`);
    }
    return data;
  }
  return {
    activeMetrics: (fromEpoch, tagFilter) =>
      call("GET", `/api/v1/metrics?from=${fromEpoch}&tag_filter=${encodeURIComponent(tagFilter)}`),
    listMonitors: (tag) => call("GET", `/api/v1/monitor?monitor_tags=${encodeURIComponent(tag)}`),
    validate: (m) => call("POST", "/api/v1/monitor/validate", m),
    create: (m) => call("POST", "/api/v1/monitor", m),
    listDowntimes: () => call("GET", "/api/v2/downtime?current_only=true"),
    createDowntime: (body) => call("POST", "/api/v2/downtime", body),
    cancelDowntime: (id) => call("DELETE", `/api/v2/downtime/${id}`),
  };
}

export async function discover(client, now = Date.now()) {
  const from = Math.floor(now / 1000) - 3600;
  const res = await client.activeMetrics(from, "service:checkout");
  const names = (res.metrics || []).filter((n) => n.startsWith("trace.")).sort();
  return { names, picked: pickApmMetric(names) };
}

export async function createAll(client, monitors, vars, log = console.log) {
  const existing = new Set((await client.listMonitors("cutover:bronto")).map((m) => m.name));
  const results = [];
  for (const raw of monitors) {
    const m = withTags(fillTemplate(raw, vars));
    if (existing.has(m.name)) {
      log(`= exists   ${m.name}`);
      results.push({ name: m.name, action: "exists" });
      continue;
    }
    await client.validate(m);
    const created = await client.create(m);
    log(`+ created  ${m.name} (id ${created.id})`);
    results.push({ name: m.name, action: "created", id: created.id });
  }
  return results;
}

export async function exportAll(client, dir) {
  const monitors = await client.listMonitors("cutover:bronto");
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (const m of monitors) {
    const file = path.join(dir, `${slug(m.name)}.json`);
    writeFileSync(file, JSON.stringify(cleanForExport(m), null, 2) + "\n");
    files.push(file);
  }
  return files;
}

export async function mute(client) {
  const existing = ourDowntimes(await client.listDowntimes());
  if (existing.length) return { action: "exists", id: existing[0].id };
  const created = await client.createDowntime(downtimeBody());
  return { action: "created", id: created.data.id };
}

export async function unmute(client) {
  const existing = ourDowntimes(await client.listDowntimes());
  for (const d of existing) await client.cancelDowntime(d.id);
  return { action: existing.length ? "canceled" : "none", ids: existing.map((d) => d.id) };
}

function loadMonitors(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")));
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = path.join(root, ".env");
  if (!existsSync(envPath)) throw new Error("No .env found. Copy .env.example to .env and fill it in.");
  const env = parseEnv(readFileSync(envPath, "utf8"));
  for (const k of ["DD_API_KEY", "DD_APP_KEY"]) {
    if (!env[k] || env[k].startsWith("your-")) throw new Error(`${k} is missing in .env`);
  }
  const client = makeClient({ site: env.DD_SITE, apiKey: env.DD_API_KEY, appKey: env.DD_APP_KEY });
  const cmd = process.argv[2];
  const override = (process.argv.find((a) => a.startsWith("--apm-metric=")) || "").split("=")[1];

  if (cmd === "discover") {
    const { names, picked } = await discover(client);
    console.log(names.length ? names.join("\n") : "No trace.* metrics for service:checkout in the last hour yet.");
    console.log(`\nLatency metric to alert on: ${picked || "(none found)"}`);
  } else if (cmd === "create") {
    let apm = override;
    if (!apm) {
      const { picked } = await discover(client);
      if (!picked) throw new Error("No checkout latency metric found yet. Wait a few minutes, or pass --apm-metric=trace.<name>");
      apm = picked;
    }
    console.log(`Using APM latency metric ${apm}`);
    await createAll(client, loadMonitors(path.join(root, "monitors", "datadog")), { APM_METRIC: apm });
  } else if (cmd === "export") {
    const files = await exportAll(client, path.join(root, "monitors", "datadog-export"));
    console.log(files.length ? files.map((f) => path.relative(root, f)).join("\n") : "No [cutover] monitors found.");
  } else if (cmd === "mute") {
    const r = await mute(client);
    console.log(r.action === "created"
      ? `Muted every cutover:bronto monitor (downtime ${r.id}). Undo with: node scripts/datadog-monitors.mjs unmute`
      : `Already muted (downtime ${r.id}).`);
  } else if (cmd === "unmute") {
    const r = await unmute(client);
    console.log(r.action === "canceled" ? `Canceled downtime ${r.ids.join(", ")}. The cutover monitors alert again.` : "No cutover downtime to cancel.");
  } else {
    console.log("Usage: node scripts/datadog-monitors.mjs discover | create [--apm-metric=trace.<name>] | export | mute | unmute");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
