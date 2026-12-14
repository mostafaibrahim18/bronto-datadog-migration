// One command to bring the tutorial's cluster to a given stage.
//
// Usage (from the repo root):
//   node scripts/up.mjs            # latest stage
//   node scripts/up.mjs --stage=1  # cluster, demo app and Datadog only (the starting point)
//   node scripts/up.mjs --stage=2  # + logs dual-shipped to Bronto by the Datadog Agent
//   node scripts/up.mjs --stage=3  # + traces and metrics to both through the Collector
//   node scripts/up.mjs --stage=4  # logs move to the Collector, Bronto only; the Agent stops collecting logs
//   node scripts/up.mjs --stage=5  # traces and metrics to Bronto only; the Datadog Agent is uninstalled
//
// Going back a stage is the rollback: --stage=3 restores both backends.
//
// Safe to re-run: the cluster is reused if it exists, and every Helm release
// is installed or upgraded in place.

import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const CLUSTER = "bronto-cutover";
export const LATEST_STAGE = 5;
export const CHARTS = {
  demo: { release: "otel-demo", chart: "open-telemetry/opentelemetry-demo", version: "0.42.8", namespace: "otel-demo" },
  datadog: { release: "datadog-agent", chart: "datadog/datadog", version: "3.282.1", namespace: "datadog" },
};
export const REPOS = [
  ["open-telemetry", "https://open-telemetry.github.io/opentelemetry-helm-charts"],
  ["datadog", "https://helm.datadoghq.com"],
];

export function parseStage(argv) {
  const arg = argv.find((a) => a.startsWith("--stage="));
  if (!arg) return LATEST_STAGE;
  const n = Number(arg.split("=")[1]);
  if (!Number.isInteger(n) || n < 1 || n > LATEST_STAGE) {
    throw new Error(`--stage must be a whole number from 1 to ${LATEST_STAGE}`);
  }
  return n;
}

// The values files each stage layers on, in order. datadog: null means the
// Agent is uninstalled.
export function valuesFor(stage) {
  const collector = stage >= 5 ? ["collector/collector-bronto-only-values.yaml"]
    : stage >= 3 ? ["collector/collector-values.yaml"] : [];
  const logs = stage >= 4 ? ["collector/collector-logs-values.yaml"] : [];
  let datadog = ["datadog/datadog-values.yaml"];
  if (stage >= 5) datadog = null;
  else if (stage === 4) datadog.push("datadog/datadog-logs-off-values.yaml");
  else if (stage >= 2) datadog.push("datadog/bronto-logs-values.yaml");
  return { demo: ["demo/otel-demo-values.yaml", ...collector, ...logs], datadog };
}

export function helmUninstallArgs(key) {
  const c = CHARTS[key];
  return ["uninstall", c.release, "-n", c.namespace];
}

export function helmArgs(key, files) {
  const c = CHARTS[key];
  return [
    "upgrade", "--install", c.release, c.chart,
    "--version", c.version,
    "-n", c.namespace, "--create-namespace",
    ...files.flatMap((f) => ["-f", f]),
  ];
}

function run(cmd, args, opts = {}) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function clusterExists() {
  const out = spawnSync("kind", ["get", "clusters"], { encoding: "utf8" });
  if (out.error) throw new Error("kind was not found on PATH");
  return out.stdout.split(/\r?\n/).map((s) => s.trim()).includes(CLUSTER);
}

function addRepo(name, url) {
  console.log(`\n> helm repo add ${name} ${url}`);
  const out = spawnSync("helm", ["repo", "add", name, url], { encoding: "utf8" });
  const text = `${out.stdout || ""}${out.stderr || ""}`;
  if (out.status !== 0 && !/already exists/i.test(text)) {
    process.stderr.write(text);
    throw new Error(`helm repo add ${name} failed`);
  }
  process.stdout.write(text);
}

// helm uninstall fails when the release is already gone; that is fine here.
function uninstall(key) {
  const args = helmUninstallArgs(key);
  console.log(`\n> helm ${args.join(" ")}`);
  const out = spawnSync("helm", args, { encoding: "utf8" });
  const text = `${out.stdout || ""}${out.stderr || ""}`;
  if (out.status !== 0 && !/not found/i.test(text)) {
    process.stderr.write(text);
    throw new Error(`helm uninstall ${CHARTS[key].release} failed`);
  }
  process.stdout.write(/not found/i.test(text) ? "Already uninstalled.\n" : text);
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  process.chdir(root);
  const stage = parseStage(process.argv.slice(2));
  const files = valuesFor(stage);
  console.log(`Bringing the cluster to stage ${stage}.`);

  if (clusterExists()) console.log(`\nkind cluster "${CLUSTER}" already exists, reusing it.`);
  else run("kind", ["create", "cluster", "--config", "cluster/kind-config.yaml"]);

  run(process.execPath, ["scripts/secrets.mjs"]);
  if (stage >= 2) {
    run("kubectl", ["label", "namespace", "otel-demo", "bronto.io/collection=otel-demo", "--overwrite"]);
  }

  REPOS.forEach(([n, u]) => addRepo(n, u));
  run("helm", ["repo", "update"]);

  // The Collector changes first, so at stage 4 it is already shipping logs
  // when the Agent stops.
  run("helm", helmArgs("demo", files.demo));
  if (files.datadog) run("helm", helmArgs("datadog", files.datadog));
  else uninstall("datadog");

  console.log(`\nDone. Pods take a few minutes on first install (images are several GB):`);
  console.log(`  kubectl get pods -A`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`\n${err.message}`);
    process.exit(1);
  }
}
