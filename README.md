# Moving Off Datadog Without a Blind Spot

Move a running Kubernetes app from Datadog to [Bronto](https://www.bronto.io) one signal at a time, with both backends live and a measured parity check before every switch-off.

The app is the [OpenTelemetry Demo](https://opentelemetry.io/docs/demo/) on kind: a shop with more than a dozen services and a load generator. It starts fully on Datadog and ends fully on Bronto, in five stages that follow three rules:

- **Copy first, cut later.** Every log, trace and metric goes to both backends during the overlap.
- **Move one signal at a time.** Logs move first, then traces and metrics, each with its own check.
- **Check before switching off.** A signal leaves Datadog only after both tools report the same counts and fire the same alerts.

![Architecture: the demo's services feed the Datadog Agent and the OpenTelemetry Collector, which send each signal to Datadog and Bronto. Numbers show the up.mjs stage that adds each path.](docs/images/architecture.png)

## Contents

- [Results](#results)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Repo layout](#repo-layout)
- [Step by step](#step-by-step)
  1. [Cluster, demo app and Datadog](#1-cluster-demo-app-and-datadog)
  2. [Logs to both backends](#2-logs-to-both-backends)
  3. [Traces and metrics to both backends](#3-traces-and-metrics-to-both-backends)
  4. [Monitors and log queries](#4-monitors-and-log-queries)
  5. [Parity gate](#5-parity-gate)
  6. [Switching Datadog off](#6-switching-datadog-off)
- [Rollback](#rollback)
- [Gotchas](#gotchas)
- [Not covered](#not-covered)
- [Clean up](#clean-up)

## Results

Measured on this repo's kind cluster on 2026-12-14. Full tables and raw output are in [parity/RESULTS.md](parity/RESULTS.md).

| Check | Datadog | Bronto | Result |
|---|---:|---:|---|
| Log lines, 17 services, 14:11–14:21 UTC | 10,256 | 10,267 | About 0.1% apart, max 1.4% per service |
| Spans, 19 services, same window | 73,273 | 73,342 | About 0.1% apart, max 1.2% per service |
| `paymentFailure` fault at 100% | 2 alerts fired | 2 alerts fired | Same alerts in both tools |
| After stage 4 (logs) | 0 logs | 16 of 17 services | Only the Collector's own logs stopped, as expected |
| After stage 5 (traces, metrics) | 0 spans | 19 of 19 services | Bronto received data every minute |

![Parity gate: per-service log and span counts in Datadog and Bronto over the same 10 minutes, with the difference for each service.](docs/images/parity-gate.png)

## Prerequisites

| Tool | Version |
|---|---|
| kind | v0.33.0 |
| OpenTelemetry Demo chart | 0.42.8 (demo 3.1.0) |
| Datadog chart | 3.282.1 (Agent 7.86.1) |
| Helm | v4.x |
| Node.js | 20 or later (for the scripts) |

- **Docker** with about 8 GB of memory for the demo plus the Datadog Agent.
- **A Datadog account** with an API key and an application key. The trial works.
- **A Bronto account** with an API key. The [14-day trial](https://www.bronto.io/pricing) needs no credit card.

The versions are pinned on purpose. Between chart releases the Collector renamed components (`otlp` became `otlp_grpc`, `spanmetrics` became `span_metrics`), so an unpinned install breaks these configs.

## Quick start

Copy `.env.example` to `.env` and fill in your three keys. `.env` is git-ignored, and `scripts/secrets.mjs` turns it into Kubernetes Secrets, so no key ever lands in a values file.

Then one command brings the cluster to any stage. It's safe to re-run.

```sh
node scripts/up.mjs            # latest stage
node scripts/up.mjs --stage=3  # or any stage from 1 to 5
```

| Stage | What changes | Datadog receives | Bronto receives |
|:---:|---|---|---|
| 1 | Demo app and Datadog Agent: the starting point | logs | — |
| 2 | The Agent sends a copy of every log to Bronto | logs | logs |
| 3 | The Collector exports traces and metrics to both | logs, traces, metrics | logs, traces, metrics |
| 4 | Logs move to the Collector; the Agent stops collecting logs | traces, metrics | logs, traces, metrics |
| 5 | Datadog exporters removed; the Agent uninstalled | — | logs, traces, metrics |

The table shows the demo's own signals. Until stage 5 the Agent also sends its usual host and Kubernetes metrics to Datadog.

Going back a stage is the rollback. `--stage=3` restores both backends.

## Repo layout

```
cluster/     kind cluster config
demo/        OpenTelemetry Demo values (its own Jaeger, Prometheus, Grafana and OpenSearch off)
datadog/     Datadog Agent values: base, Bronto log copy (stage 2), logs off (stage 4)
collector/   Collector layers: both backends (stage 3), logs (stage 4), Bronto only (stage 5)
monitors/    Datadog monitor definitions, exports, translation table, MCP prompts
parity/      compare-logs, compare-spans, after-switch, and RESULTS.md
scripts/     up.mjs (stages), secrets, Datadog monitors and retention filter
docs/images/ diagrams used in this README
```

## Step by step

These sections run the same steps as `up.mjs`, by hand, with a check after each one. Run everything from the repo root. The commands work in PowerShell and bash.

### 1. Cluster, demo app and Datadog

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

**Check**
- The shop opens at http://localhost:8080 after `kubectl port-forward -n otel-demo svc/frontend-proxy 8080:8080`.
- `kubectl exec -n datadog ds/datadog-agent -c agent -- agent status` shows the Logs Agent running.
- In Datadog, **Logs** filtered on `service:checkout` shows lines.

### 2. Logs to both backends

The Datadog Agent keeps shipping every log to Datadog and sends a copy to Bronto. No application changes.

```sh
kubectl label namespace otel-demo bronto.io/collection=otel-demo --overwrite
helm upgrade datadog-agent datadog/datadog --version 3.282.1 -n datadog -f datadog/datadog-values.yaml -f datadog/bronto-logs-values.yaml
kubectl rollout status ds/datadog-agent -n datadog
```

**Check**
- `agent status` lists two reliable HTTPS destinations in the **Logs Agent** section, and `LogsSent` runs at about twice `LogsProcessed`.
- In Bronto, **Search** shows the `checkout` dataset in the `otel-demo` collection. Datasets are named after each log's `service` tag; the collection comes from the namespace label.

### 3. Traces and metrics to both backends

The demo already runs an OpenTelemetry Collector on every node. `collector/collector-values.yaml` adds a Datadog exporter and a Bronto OTLP exporter to it, so every span and metric goes to both. Metrics are converted from cumulative to delta on the Bronto path only.

```sh
helm upgrade otel-demo open-telemetry/opentelemetry-demo --version 0.42.8 -n otel-demo -f demo/otel-demo-values.yaml -f collector/collector-values.yaml
kubectl rollout status ds/otel-collector-agent -n otel-demo
kubectl logs -n otel-demo ds/otel-collector-agent --tail=30
```

**Check**
- The Collector log shows no `error` lines about `datadog` or `otlp_http/bronto`.
- Datadog **APM > Services** lists `checkout`, `payment`, `frontend` and the rest.
- Bronto **Tracing** shows the same services. Checkout never starts a trace, so find one by pasting a `trace_id` from a payment log into the trace search.
- Bronto **Metrics** lists the demo's metrics, for example `demo.payment.transactions`.

### 4. Monitors and log queries

Create the starting Datadog monitors (the alerts a team already relies on), then export them:

```sh
node scripts/datadog-monitors.mjs discover   # finds checkout's APM latency metric
node scripts/datadog-monitors.mjs create     # creates the [cutover] monitors, skips existing ones
node scripts/datadog-monitors.mjs export     # writes them to monitors/datadog-export/
```

- [monitors/translation-table.md](monitors/translation-table.md) maps each Datadog query and monitor to its Bronto equivalent.
- [monitors/bronto/README.md](monitors/bronto/README.md) has the prompts used to rebuild them through Bronto's Hosted MCP Server. New monitors start muted, so a person reviews them before they can page anyone.

### 5. Parity gate

Ask both tools the same question over the same closed window, by default the 10 minutes that ended 5 minutes ago:

```sh
node parity/compare-logs.mjs    # log lines per service, namespace otel-demo
node parity/compare-spans.mjs   # spans per service, env bronto-cutover
```

Each prints a side-by-side table, saves it to `parity/results/`, and exits `0` on PASS or `2` on FAIL. A service passes when it's within `--tolerance` (default 5%) or off by no more than `--min-diff` events (default 3).

| Option | What it does |
|---|---|
| `--minutes` | Window length |
| `--lag` | How far the window ends before now |
| `--tolerance` | Allowed difference per service, in percent |
| `--min-diff` | Allowed difference per service, in events |
| `--alias=datadogName=brontoName` | Maps a service the two tools name differently |

The log check already maps the Collector's own logs (`otel-collector-agent` in Datadog, `opentelemetry-collector-contrib` in Bronto).

**Where the counts come from**
- **Datadog logs:** Logs Analytics. The script first checks that no index has an exclusion filter, so indexed equals ingested.
- **Datadog spans:** exact counts from Spans Analytics. Datadog indexes only a sample of spans by default, so turn on a 100% retention filter for this cluster first, then compare a window that starts after it:

  ```sh
  node scripts/datadog-retention.mjs enable    # later: disable
  ```

  `--source=usage` uses Datadog's ingested-spans usage metric instead. It needs no setup, but it's an estimate bucketed by arrival time, so single services drift over short windows.
- **Bronto:** its `/search` API, with the `otel-demo` collection grouped by `Log:service` and the traces source grouped by `Resource:service.name`.

One window on the demo's steady load proves the method. On a real system, run the check over several windows, including peak hours.

### 6. Switching Datadog off

Bronto's monitors are live (step 4) and the parity gate passed (step 5). Now switch Datadog off one signal at a time, and check after each step that Bronto still receives every service it received during the gate.

**6.1 Silence Datadog's alerts.** Signals are about to stop arriving there, and a monitor without data would page someone. One downtime covers every monitor tagged `cutover:bronto`:

```sh
node scripts/datadog-monitors.mjs mute
```

**6.2 Logs (stage 4).** The Collector tails the same container log files the Agent read and sends them to Bronto only. The Agent stops collecting logs.

```sh
node scripts/up.mjs --stage=4
```

- `collector/collector-logs-values.yaml` turns on the Collector's logs preset for the `otel-demo` namespace and sends the logs with the header `x-bronto-collection: otel-demo`. `k8s_attributes` sets `service.name` from the pod's `app.kubernetes.io/component` label (the same rule the Agent used), and `transform` falls back to the container name. The logs land in the same collection and datasets, so the Bronto log monitor keeps its source.
- `datadog/datadog-logs-off-values.yaml` replaces `datadog/bronto-logs-values.yaml` and turns the Agent's log collection off.

Once a full window has passed (15 minutes by default):

```sh
node parity/after-switch.mjs --signal=logs
```

It compares Bronto's count per service now with its count in the last parity result, shows what Datadog still receives, and reports any service that stopped reaching Bronto.

**6.3 Traces and metrics (stage 5).** `collector/collector-bronto-only-values.yaml` replaces `collector/collector-values.yaml`: the same file with every Datadog line removed. The Agent is uninstalled.

```sh
node scripts/up.mjs --stage=5
node scripts/datadog-retention.mjs disable
```

Once a full window has passed:

```sh
node parity/after-switch.mjs --signal=spans
```

## Rollback

Every step can be undone until you delete the Datadog account:

```sh
node scripts/up.mjs --stage=3
node scripts/datadog-monitors.mjs unmute
```

## Gotchas

- **The Agent forwards only logs to Bronto.** Traces and metrics in Datadog's format aren't ingested, which is why they go through the Collector.
- **`force_use_http` applies to every log destination**, so the Agent's own path to Datadog switches to HTTPS too.
- **Service tags decide dataset names.** Without `podLabelsAsTags`, the demo's services fall back to the image name and land in one dataset called `demo`.
- **Fields change names.** Agent logs carry `Log:service`; Collector logs carry `Resource:service.name`. OpenTelemetry attributes always carry the `Resource:` prefix in Bronto filters.
- **Bronto monitor windows start at 5 minutes**, so an alert can fire a few minutes later than a 1-minute Datadog monitor.
- **The latency SLO can't page fast.** It alerts on budget burn over 28 days. For quick paging on slowdowns, add a 5-minute metric monitor on the span-metrics latency metric (`traces.span.metrics.duration`), which Bronto already receives.
- **The Collector doesn't ship its own logs.** The logs preset skips its own files so it never reads its own output in a loop.
- **Restarting the Collector costs one metrics minute**, because `cumulativetodelta` drops the first reading after a restart. A 5-minute monitor rides through it.
- **Log history doesn't move.** Bronto doesn't backfill; ingest accepts events up to 2 hours old. Keep Datadog's archive for as long as your retention rules require.

## Not covered

Dashboards, alert routing to PagerDuty or Slack, Datadog log pipelines and facets, RUM, and synthetics. Those are the next things to move once the signals are across.

## Clean up

```sh
kind delete cluster --name bronto-cutover
```
