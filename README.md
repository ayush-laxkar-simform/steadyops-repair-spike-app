# steadyops-repair-spike-checkout

Throwaway demo app for testing SteadyOps' repair agents end to end (VM, Azure App Service,
Azure Container Apps). Not a real product. Safe to delete.

- `GET /healthz` — 200 `{"status":"ok"}`.
- `POST /checkout` — 200 with an order id, or 500 when `SPIKE_FAULT=bad_config`.
- Structured JSON logs (pino): correlation id per request, redacted auth/secret fields,
  business events (`checkout_completed` / `checkout_failed`) as structured fields.
- Ships telemetry to Application Insights when `APPLICATIONINSIGHTS_CONNECTION_STRING` is set.
- `SPIKE_FAULT` env var selects a failure mode: `bad_config`, `cpu_spike`, `crash_loop`,
  `service_down`, or unset for normal operation.
