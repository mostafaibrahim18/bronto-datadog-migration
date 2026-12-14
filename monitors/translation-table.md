# Datadog to Bronto translation table

Written by hand: there is no automatic converter. Datadog log search syntax on
the left, Bronto's SQL-style filters on the right. In Bronto, attribute names go
in double quotes (required when they contain `.` or `-`) and string values in
single quotes.

## Log queries

| Datadog log search | Bronto filter | Notes |
|---|---|---|
| `service:payment` | dataset `payment` in collection `otel-demo` | Bronto turns the `service` tag into a dataset, so the service filter becomes a dataset pick |
| `service:payment status:warn` | `level = 'warn'` on dataset `payment` | Bronto ignores Datadog's `status`; the payment service writes `level` into its JSON |
| `@err.message:"Payment request failed*"` | `"err.message" LIKE 'Payment request failed%'` | Dotted key in double quotes, `%` instead of `*` |
| `service:payment @amount.currencyCode:(EUR OR USD)` | `"amount.currencyCode" IN ('EUR', 'USD')` | `OR` list becomes `IN` |
| `-status:info` | `level != 'info'` | Negation |
| `@lastFourDigits:*` | `"lastFourDigits" IS NOT NULL` | Existence check |
| `env:bronto-cutover` (on metrics and spans) | `"Resource:deployment.environment.name" = 'bronto-cutover'` | OpenTelemetry resource attributes keep their name and gain a `Resource:` prefix |
| `kube_namespace:otel-demo` (Agent logs) | `"Log:kube_namespace" = 'otel-demo'`, or pick the `otel-demo` collection | Tags the Datadog Agent attaches arrive in Bronto with a `Log:` prefix |
| `"Transaction complete"` (free text) | `'Transaction complete'` or `@raw ILIKE '%Transaction complete%'` | Bare text searches the raw message |

## Monitors

| Datadog monitor | Bronto equivalent | Carries over? |
|---|---|---|
| **[cutover] Payment failures in logs**: log alert, `service:payment status:warn kube_namespace:otel-demo`, count over 5m > 3 | Dataset monitor on `otel-demo` / `payment`, filter `level = 'warn'`, count over **5m**, above 3 | Same |
| **[cutover] Payment transactions stopped**: `sum(last_5m):sum:demo.payment.transactions{env:bronto-cutover}.as_count() < 1`, notify on no data | Metric monitor on `demo.payment.transactions`, Sum over **5m**, below 1, filter `"Resource:deployment.environment.name" = 'bronto-cutover'`, no-data alert on | Same (Bronto receives it as delta) |
| **[cutover] Checkout p95 latency**: APM metric monitor, p95 > 500 ms over 5m | **SLO** on `checkout`'s entry spans (latency target 500 ms) with an attainment alert, set up in the Bronto UI | Changes shape: Bronto monitors run on logs and metrics, not traces |
| Watchdog (automatic anomaly detection) | Anomaly Detection Monitor, configured per query | Changes shape: opt-in per query instead of automatic |
| Composite monitors | none | Doesn't carry over |
| 1-minute evaluation windows | 5 minutes minimum (5m, 10m, 30m, 1h, 2h, 4h, 1d) | Changes shape: alerts can fire later |

Field names were checked against the live `payment` dataset with Bronto's
`get_keys` before the Bronto monitors were created.

## After logs move to the Collector (stage 4)

The Agent and the Collector name the same things differently in Bronto. Saved searches and monitors that group or filter on these fields need the new name:

| Shipped by the Datadog Agent | Shipped by the OpenTelemetry Collector |
|---|---|
| `Log:service` | `Resource:service.name` |
| `Log:kube_namespace` | `Resource:k8s.namespace.name` |
| `Log:pod_name` | `Resource:k8s.pod.name` |
| `Log:br_collection` tag sets the collection | `x-bronto-collection` header sets the collection |

The collection (`otel-demo`) and the dataset names stay the same, so dataset monitors such as the payment-failures monitor keep their source.
