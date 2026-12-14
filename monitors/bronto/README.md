# Rebuilding the monitors in Bronto

The log and metric monitors are rebuilt through Bronto's hosted MCP server from
an AI assistant (here, Claude with the Bronto connector at
`https://mcp.us.bronto.io/mcp`). Monitors created over MCP always start
**muted**, so nothing pages anyone until the parity gate has passed.

## 1. Check the field names first

> Using Bronto, list the keys in the `payment` dataset of the `otel-demo`
> collection, and show me the distinct values of `level` over the last hour.

## 2. Create the log monitor

> Using Bronto, create a monitor named "Payment failures in logs (from Datadog)"
> on the `payment` dataset in the `otel-demo` collection. Count logs where
> `level = 'warn'`, over a 5-minute window, and alert when the count is above 3.

## 3. Create the metric monitor

> Using Bronto, create a monitor named "Payment transactions stopped (from
> Datadog)" on the metric `demo.payment.transactions`, filtered to
> `"Resource:deployment.environment.name" = 'bronto-cutover'`. Use Sum over a
> 5-minute window, alert when it is below 1, and also alert when no data arrives.

OpenTelemetry resource attributes carry a `Resource:` prefix in Bronto. Without
it the filter matches nothing and the monitor reports no data.

## 4. Check them

> Using Bronto, validate my monitors and show me which datasets in the
> `otel-demo` collection have no monitor.

## 5. Checkout latency becomes an SLO (Bronto UI)

Bronto monitors don't run on traces, so the Datadog APM latency monitor becomes
an SLO: **SLOs > New SLO**, service `checkout`, latency target 500 ms, then turn
on the attainment alert.
