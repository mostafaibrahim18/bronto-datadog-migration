# Parity results

Measured on 2026-12-14 on the tutorial's kind cluster, with both backends receiving everything. Both checks used the same closed window: **14:11:00 to 14:21:00 UTC** (10 minutes that ended 5 minutes before the run). Tolerance: 5% per service, or 3 events for small services.

Raw output: [`results/logs-2026-12-14T14-26-43-970Z.json`](results/logs-2026-12-14T14-26-43-970Z.json) and [`results/spans-2026-12-14T14-26-17-810Z.json`](results/spans-2026-12-14T14-26-17-810Z.json). After the switch-off: [`results/after-logs-2026-12-14T15-40-15-836Z.json`](results/after-logs-2026-12-14T15-40-15-836Z.json) and [`results/after-spans-2026-12-14T16-12-55-583Z.json`](results/after-spans-2026-12-14T16-12-55-583Z.json).

## Logs: PASS

```sh
node parity/compare-logs.mjs
```

Container log lines per service in namespace `otel-demo`. Datadog: Logs Analytics (no exclusion filters, so indexed = ingested). Bronto: `/search` on the `otel-demo` collection grouped by `Log:service`.

| Service | Datadog | Bronto | Diff |
|---|---:|---:|---:|
| accounting | 42 | 42 | 0% |
| ad | 209 | 212 | 1.4% |
| agent | 270 | 270 | 0% |
| astronomy-db | 4 | 4 | 0% |
| cart | 1,742 | 1,740 | 0.1% |
| email | 41 | 41 | 0% |
| fraud-detection | 21 | 21 | 0% |
| frontend | 2,172 | 2,179 | 0.3% |
| image-provider | 2,467 | 2,467 | 0% |
| kafka | 461 | 461 | 0% |
| opamp-server | 160 | 161 | 0.6% |
| opentelemetry-collector-contrib ¹ | 1,766 | 1,766 | 0% |
| payment | 42 | 42 | 0% |
| quote | 99 | 100 | 1% |
| recommendation | 528 | 527 | 0.2% |
| shipping | 222 | 224 | 0.9% |
| valkey-cart | 10 | 10 | 0% |
| **Total** | **10,256** | **10,267** | **0.1%** |

¹ The Collector's own logs. Datadog names the service `otel-collector-agent` (from the pod label), Bronto `opentelemetry-collector-contrib` (from the log's service field). The script maps one to the other.

## Spans: PASS

```sh
node scripts/datadog-retention.mjs enable   # once, at least 15 minutes before
node parity/compare-spans.mjs
```

Spans per service with `deployment.environment.name = bronto-cutover`. Datadog: exact counts from Spans Analytics, with a 100% retention filter so every span is indexed. Bronto: `/search` on the traces source grouped by `Resource:service.name`.

| Service | Datadog | Bronto | Diff |
|---|---:|---:|---:|
| accounting | 65 | 65 | 0% |
| ad | 483 | 489 | 1.2% |
| agent | 630 | 630 | 0% |
| cart | 2,135 | 2,138 | 0.1% |
| checkout | 282 | 282 | 0% |
| currency | 653 | 650 | 0.5% |
| email | 84 | 84 | 0% |
| flagd | 8,632 | 8,640 | 0.1% |
| fraud-detection | 43 | 43 | 0% |
| frontend | 17,013 | 17,044 | 0.2% |
| frontend-proxy | 19,754 | 19,747 | 0% |
| frontend-web | 11,224 | 11,224 | 0% |
| image-provider | 2,527 | 2,547 | 0.8% |
| load-generator | 1,116 | 1,118 | 0.2% |
| payment | 45 | 45 | 0% |
| product-catalog | 6,486 | 6,492 | 0.1% |
| quote | 297 | 300 | 1% |
| recommendation | 1,585 | 1,585 | 0% |
| shipping | 219 | 219 | 0% |
| **Total** | **73,273** | **73,342** | **0.1%** |

## Why the span check needs a retention filter

Without it, `--source=usage` compares Datadog's ingested-spans usage metric. That metric is an estimate bucketed by arrival time: over 10 minutes single services drifted by up to 20%, and over 30 minutes Bronto read about 3.5% higher across the board. With every span indexed, the same window agrees to 0.1%.

## Fault test

With `paymentFailure` at 100% (16:28 to 16:40 Cairo, 14:28 to 14:40 UTC), the same two alerts fired in both tools: payment failures in logs, and payment transactions stopped. The checkout latency check stayed OK in both.

## After the switch-off: no blind spot

```sh
node parity/after-switch.mjs --signal=logs
node parity/after-switch.mjs --signal=spans
```

Each check compares Bronto's count per service in a fresh 10-minute window that falls entirely after the switch with Bronto's count in the parity run above, and shows what Datadog still receives.

| Signal | Switched | Window (UTC) | Services before → now | Bronto before → now | Datadog now |
|---|---|---|---|---|---|
| Logs (stage 4) | 15:23 | 15:25 to 15:35 | 17 → 16 ¹ | 10,267 → 8,986 | 0 |
| Spans (stage 5) | 15:41 | 15:57 to 16:07 | 19 → 19 | 73,342 → 74,657 | 0 |

¹ The one service that stopped is `opentelemetry-collector-contrib`, the Collector's own logs, which the Collector does not tail. Without them the totals are 8,501 before and 8,986 now. Every other service kept its dataset in Bronto.

During both switches Bronto received data every minute. Per-minute counts in Bronto from 15:10 to 16:10 UTC: 725 to 1,125 log lines (collection `otel-demo`) and 5,185 to 8,815 spans (`deployment.environment.name = bronto-cutover`), with no empty minute. The lowest span minute, 15:23, is the stage 4 rollout. The payment transactions metric missed one minute (15:41) while the new Collector started, because `cumulativetodelta` drops the first reading after a restart; the 5-minute monitor stayed OK.
