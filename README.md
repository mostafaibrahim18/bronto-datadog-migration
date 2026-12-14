# Moving Off Datadog Without a Blind Spot

Companion repo for the tutorial: a running Kubernetes app (the OpenTelemetry Demo on kind) moves from Datadog to Bronto one signal at a time, with both backends live, and a measured parity check before each switch-off.

## Pinned versions

| Tool | Version |
|---|---|
| kind | v0.33.0 |
| OpenTelemetry Demo chart | 0.42.8 (demo 3.1.0) |
| Datadog chart | 3.282.1 (Agent 7.86.1) |
| Helm | v4.x |
| Node.js | 20 or later (for the scripts) |

Docker needs about 8 GB of memory for the demo plus the Datadog Agent.

## Setup

Copy `.env.example` to `.env` and fill in your Datadog API key, Datadog application key, and Bronto API key. `.env` is git-ignored.

## Quick start

One command brings the cluster to any stage of the tutorial (safe to re-run):

```sh
node scripts/up.mjs            # latest stage
node scripts/up.mjs --stage=1  # starting point: demo app monitored by Datadog
node scripts/up.mjs --stage=2  # + logs dual-shipped to Bronto
node scripts/up.mjs --stage=3  # + traces and metrics to both through the Collector
node scripts/up.mjs --stage=4  # logs move to the Collector, Bronto only
node scripts/up.mjs --stage=5  # traces and metrics to Bronto only, Datadog Agent uninstalled
```

Going back a stage is the rollback: `--stage=3` restores both backends.

The sections below run the same steps by hand.

## 1. Cluster, demo app and Datadog (the starting point)

Run from the repo root. The commands work in PowerShell and bash.

```sh
kind create cluster --config cluster/kind-config.yaml
node scripts/secrets.mjs

helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts
helm repo add datadog https://helm.datadoghq.com
helm repo update

helm install otel-demo open-telemetry/opentelemetry-demo --version 0.42.8 -n otel-demo -f demo/otel-demo-values.yaml
helm install datadog-agent datadog/datadog --version 3.282.1 -n datadog -f datadog/datadog-values.yaml
```

The first install pulls several GB of images. Watch until every pod is `Running`:

```sh
kubectl get pods -n otel-demo
kubectl get pods -n datadog
```

Open the shop at http://localhost:8080 :

```sh
kubectl port-forward -n otel-demo svc/frontend-proxy 8080:8080
```

Check that the Agent is collecting logs:

```sh
kubectl exec -n datadog ds/datadog-agent -c agent -- agent status
```

In Datadog, open **Logs** and filter on `service:checkout`.

## 2. Logs to both backends

The Datadog Agent keeps shipping every log to Datadog and sends a copy to Bronto. No application changes.

```sh
kubectl label namespace otel-demo bronto.io/collection=otel-demo --overwrite
helm upgrade datadog-agent datadog/datadog --version 3.282.1 -n datadog -f datadog/datadog-values.yaml -f datadog/bronto-logs-values.yaml
kubectl rollout status ds/datadog-agent -n datadog
```

Check the Agent picked up the extra endpoint (look at the **Logs Agent** section):

```sh
kubectl exec -n datadog ds/datadog-agent -c agent -- agent status
```

In Bronto, open **Search** and pick the `checkout` dataset in the `otel-demo` collection. Datasets are named after each log's `service` tag; the collection comes from the namespace label.

## 3. Traces and metrics to both backends

The demo already runs an OpenTelemetry Collector on every node. `collector/collector-values.yaml` adds a Datadog exporter and a Bronto OTLP exporter to it, so every span and metric goes to both.

```sh
helm upgrade otel-demo open-telemetry/opentelemetry-demo --version 0.42.8 -n otel-demo -f demo/otel-demo-values.yaml -f collector/collector-values.yaml
kubectl rollout status ds/otel-collector-agent -n otel-demo
kubectl logs -n otel-demo ds/otel-collector-agent --tail=30
```

The Collector log should show no `error` lines about `datadog` or `otlp_http/bronto`.

- Datadog: **APM > Services** lists `checkout`, `payment`, `frontend` and the rest.
- Bronto: **Tracing** shows the same services; open a `checkout` trace.
- Bronto: **Metrics** lists the demo's metrics (for example `app.payment.transactions`). Metrics are converted to delta before they reach Bronto.

## 4. Monitors and log queries

Create the starting Datadog monitors (the alerts a team already relies on), then export them:

```sh
node scripts/datadog-monitors.mjs discover   # finds checkout's APM latency metric
node scripts/datadog-monitors.mjs create     # creates the [cutover] monitors, skips existing ones
node scripts/datadog-monitors.mjs export     # writes them to monitors/datadog-export/
```

`monitors/translation-table.md` maps each Datadog query and monitor to its Bronto equivalent. `monitors/bronto/README.md` has the prompts used to rebuild them through Bronto's hosted MCP server; they start muted.

## 5. Parity gate

Ask both tools the same question over the same closed window (by default the 10 minutes that ended 5 minutes ago):

```sh
node parity/compare-logs.mjs    # log lines per service, namespace otel-demo
node parity/compare-spans.mjs   # spans per service, env bronto-cutover
```

Each prints a side-by-side table, saves it to `parity/results/`, and exits 0 on PASS (every service within `--tolerance`, default 5%) or 2 on FAIL. Options: `--minutes`, `--lag`, `--tolerance`, `--min-diff` (a service also passes when it is off by no more than this many events, default 3), and `--alias=datadogName=brontoName` for a service the two tools name differently. The log check already maps the Collector's own logs (`otel-collector-agent` in Datadog, `opentelemetry-collector-contrib` in Bronto).

- Datadog log counts come from Logs Analytics. The script checks first that no index has an exclusion filter on, so indexed equals ingested.
- Datadog span counts are exact counts from Spans Analytics. Datadog indexes only a sample of spans by default, so turn on a 100% retention filter for this cluster first, then compare a window that starts after it:

  ```sh
  node scripts/datadog-retention.mjs enable    # later: disable
  ```

  `--source=usage` uses Datadog's ingested-spans usage metric instead: no setup, but it's an estimate bucketed by arrival time, so single services drift over short windows.
- Bronto counts come from its `/search` API: the `otel-demo` collection grouped by `Log:service`, and the traces source grouped by `Resource:service.name`.

The measured tables, the window and the fault test are in [parity/RESULTS.md](parity/RESULTS.md).

## 6. Switching Datadog off

Bronto's monitors are already live (section 4) and the parity gate passed (section 5). Now switch Datadog off one signal at a time. After each step, check that Bronto still receives every service it received during the gate.

**1. Silence Datadog's alerts.** Signals are about to stop arriving there, and a monitor without data would page someone. One downtime covers every monitor tagged `cutover:bronto`:

```sh
node scripts/datadog-monitors.mjs mute
```

**2. Logs (stage 4).** The Collector tails the same container log files the Agent read and sends them to Bronto only. The Agent stops collecting logs.

```sh
node scripts/up.mjs --stage=4
```

- `collector/collector-logs-values.yaml` turns on the Collector's log preset for the `otel-demo` namespace, sets `service.name` from the pod's `app.kubernetes.io/component` label (the same rule the Agent used), and sends the logs with the header `x-bronto-collection: otel-demo`. The logs land in the same collection and datasets, so the Bronto log monitor keeps its source.
- `datadog/datadog-logs-off-values.yaml` replaces `datadog/bronto-logs-values.yaml` and turns the Agent's log collection off.
- In Bronto, the service field changes from `Log:service` (Agent) to `Resource:service.name` (Collector).
- The Collector's own logs are no longer shipped: a Collector that tails its own files reads back its own output.

Once a full window has passed (15 minutes by default):

```sh
node parity/after-switch.mjs --signal=logs
```

It compares Bronto's count per service now with Bronto's count in the last parity result, shows what Datadog still receives, and reports any service that stopped reaching Bronto.

**3. Traces and metrics (stage 5).** `collector/collector-bronto-only-values.yaml` replaces `collector/collector-values.yaml`: the same file with every Datadog line removed. The Agent is uninstalled.

```sh
node scripts/up.mjs --stage=5
node scripts/datadog-retention.mjs disable
```

Once a full window has passed:

```sh
node parity/after-switch.mjs --signal=spans
```

**Rollback.** Every step can be undone until you delete the Datadog account:

```sh
node scripts/up.mjs --stage=3
node scripts/datadog-monitors.mjs unmute
```

## Clean up

```sh
kind delete cluster --name bronto-cutover
```
