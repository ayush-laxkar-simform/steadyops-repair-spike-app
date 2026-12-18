// SteadyOps repair-spike demo app: a tiny "checkout" service, deployed identically to a VM
// (docker run), an App Service (zip deploy) and a Container App, so the same fault-and-repair
// test can be run against all three compute types.
//
// Structured logging (set up by hand, no third-party installer):
//  - pino, JSON lines to stdout (captured by Docker/App Service log stream/journald alike).
//  - LOG_LEVEL env var controls verbosity (default "info").
//  - pino-http gives every request a correlation id (x-request-id, generated if absent) and
//    logs method/path/status/duration automatically.
//  - `redact` strips authorization headers and any "password"/"token" field from logs.
//  - Business events (checkout started/completed/failed) are logged as structured fields, not
//    string concatenation, so they can be queried.
//
// Fault toggle: SPIKE_FAULT selects a failure mode for the repair-agent test matrix.
//   bad_config    - /checkout always answers 500 (a bad "config" value), like a real bad setting.
//   cpu_spike     - a background loop pins one CPU core, like a runaway request handler.
//   crash_loop    - the process exits immediately after boot, like a broken deploy.
//   service_down  - the server never starts listening, like a hung/dead service.
//   code_bug      - a real bug in applyDiscount() throws on orders with no discount code.
//   (unset/none)  - behaves normally.

"use strict";

const SPIKE_FAULT = process.env.SPIKE_FAULT || "none";

if (SPIKE_FAULT === "crash_loop") {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ level: 50, msg: "fatal boot error: missing required config DB_POOL_SIZE", time: Date.now() }));
  process.exit(1);
}

const pino = require("pino");
const pinoHttp = require("pino-http");
const http = require("http");
const crypto = require("crypto");

let appInsights = null;
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
  try {
    appInsights = require("applicationinsights");
    appInsights
      .setup()
      .setAutoCollectConsole(true, true)
      .setAutoCollectExceptions(true)
      .setAutoCollectPerformance(true, true)
      .setAutoCollectRequests(true)
      .setSendLiveMetrics(false)
      .start();
    appInsights.defaultClient.context.tags[appInsights.defaultClient.context.keys.cloudRole] =
      process.env.SPIKE_ROLE_NAME || "steadyops-repair-spike-checkout";
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({ level: 40, msg: "Application Insights SDK not available", error: String(err) }));
  }
}

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  redact: {
    paths: ["req.headers.authorization", "req.headers.cookie", "*.password", "*.token", "*.dsn"],
    censor: "[redacted]",
  },
  formatters: { level: (label) => ({ level: label }) },
  base: { service: "steadyops-repair-spike-checkout", role: process.env.SPIKE_ROLE_NAME || "unknown" },
});

const httpLogger = pinoHttp({
  logger,
  genReqId: (req) => req.headers["x-request-id"] || crypto.randomUUID(),
  customSuccessMessage: (req, res) => `${req.method} ${req.url} -> ${res.statusCode}`,
  customErrorMessage: (req, res, err) => `${req.method} ${req.url} -> ${res.statusCode} (${err.message})`,
});

if (SPIKE_FAULT === "cpu_spike") {
  logger.warn({ fault: "cpu_spike" }, "starting a background busy-loop to simulate runaway CPU");
  setImmediate(function spin() {
    const until = Date.now() + 5;
    while (Date.now() < until) {
      /* burn */
    }
    setImmediate(spin);
  });
}

// BUG (SPIKE_FAULT=code_bug): discount.code is read without checking it exists first. An order
// with no discount code throws "Cannot read properties of undefined (reading 'toUpperCase')"
// instead of treating "no discount" as valid input.
function applyDiscount(order) {
  const code = order.discount.code.toUpperCase();
  return code === "SAVE10" ? Math.round(order.amount_cents * 0.9) : order.amount_cents;
}

const server = http.createServer((req, res) => {
  httpLogger(req, res);
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/checkout" && req.method === "POST") {
    if (SPIKE_FAULT === "bad_config") {
      req.log.error({ event: "checkout_failed", reason: "config_missing", field: "PAYMENT_GATEWAY_URL" }, "checkout failed: payment gateway not configured");
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "payment gateway not configured" }));
      return;
    }
    const orderId = crypto.randomUUID();
    let amount = 2599;
    if (SPIKE_FAULT === "code_bug") {
      try {
        amount = applyDiscount({ amount_cents: amount, discount: req.headers["x-discount"] ? { code: req.headers["x-discount"] } : undefined });
      } catch (err) {
        req.log.error({ event: "checkout_failed", reason: "unhandled_exception", err: err.message, stack: err.stack }, "checkout failed: unhandled exception in applyDiscount");
        if (appInsights) appInsights.defaultClient.trackException({ exception: err });
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
        return;
      }
    }
    req.log.info({ event: "checkout_completed", order_id: orderId, amount_cents: amount }, "checkout completed");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ order_id: orderId, status: "completed" }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

if (SPIKE_FAULT !== "service_down") {
  const port = Number(process.env.WEBSITES_PORT || process.env.PORT || 8080);
  server.listen(port, () => {
    logger.info({ port, fault: SPIKE_FAULT }, "steadyops-repair-spike-checkout listening");
  });
} else {
  logger.warn({ fault: "service_down" }, "intentionally not starting the HTTP listener");
}
