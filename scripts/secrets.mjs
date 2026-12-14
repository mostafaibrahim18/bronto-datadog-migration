// Creates the Kubernetes namespaces and Secrets this tutorial uses, from .env.
// Keys never land in a values file or in git.
//
// Usage (from the repo root):   node scripts/secrets.mjs
// Re-running is safe: every object is applied, not created.

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const REQUIRED = ["DD_API_KEY", "DD_APP_KEY", "BRONTO_INGEST_API_KEY", "BRONTO_INGEST_URL"];
const PLACEHOLDER = /^your-/;

export function parseEnv(text) {
  const env = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

export function validate(env) {
  const problems = [];
  for (const key of REQUIRED) {
    if (!env[key]) problems.push(`${key} is missing`);
    else if (PLACEHOLDER.test(env[key])) problems.push(`${key} still has the placeholder value`);
  }
  return problems;
}

// The Datadog Agent's logs_config.additional_endpoints, as the JSON that
// DD_LOGS_CONFIG_ADDITIONAL_ENDPOINTS expects. Used from batch 2 on.
export function brontoLogsEndpoint(env) {
  const host = new URL(env.BRONTO_INGEST_URL).hostname;
  return JSON.stringify([
    { api_key: env.BRONTO_INGEST_API_KEY, Host: host, Port: 443, is_reliable: true },
  ]);
}

export function plan(env) {
  const datadog = { "api-key": env.DD_API_KEY, "app-key": env.DD_APP_KEY };
  return {
    namespaces: ["datadog", "otel-demo"],
    secrets: [
      { namespace: "datadog", name: "datadog-secret", data: datadog },
      { namespace: "otel-demo", name: "datadog-secret", data: datadog },
      {
        namespace: "datadog",
        name: "bronto-secret",
        data: { "api-key": env.BRONTO_INGEST_API_KEY, "logs-additional-endpoints": brontoLogsEndpoint(env) },
      },
      { namespace: "otel-demo", name: "bronto-secret", data: { "api-key": env.BRONTO_INGEST_API_KEY } },
    ],
  };
}

function kubectl(args, input) {
  return execFileSync("kubectl", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
}

function applyNamespace(name) {
  const yaml = kubectl(["create", "namespace", name, "--dry-run=client", "-o", "yaml"]);
  process.stdout.write(kubectl(["apply", "-f", "-"], yaml));
}

function applySecret({ namespace, name, data }) {
  const literals = Object.entries(data).map(([k, v]) => `--from-literal=${k}=${v}`);
  const yaml = kubectl(["create", "secret", "generic", name, "-n", namespace, ...literals, "--dry-run=client", "-o", "yaml"]);
  process.stdout.write(kubectl(["apply", "-f", "-"], yaml));
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const envPath = path.join(root, ".env");
  if (!existsSync(envPath)) {
    console.error(`No .env found at ${envPath}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  const env = parseEnv(readFileSync(envPath, "utf8"));
  const problems = validate(env);
  if (problems.length) {
    console.error("Fix .env first:\n  - " + problems.join("\n  - "));
    process.exit(1);
  }
  const { namespaces, secrets } = plan(env);
  namespaces.forEach(applyNamespace);
  secrets.forEach(applySecret);
  console.log("Namespaces and secrets are in place.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
