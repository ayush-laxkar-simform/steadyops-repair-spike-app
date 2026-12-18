// SteadyOps repair-spike demo app: a tiny "checkout" service, deployed identically to a VM
// (docker run), an App Service (zip deploy) and a Container App.
//
// This version carries three realistic latent bugs, always present (no env-var toggle), each
// surfaced only by real traffic patterns rather than by an Azure control-plane change, so an
// investigator cannot simply attribute the incident to "someone's recent admin change":
//   GET  /report        - a memory leak: retains every response body forever. Heavy repeated
//                          use grows memory until the platform OOM-kills the process.
//   GET  /pay            - simulates a slow downstream payment gateway with only 2 concurrent
//                          slots and no timeout/circuit breaker. Moderate concurrent load queues
//                          requests until they time out (classic pool exhaustion).
//   POST /bulk-checkout  - processes `count` items with a synchronous (blocking) per-item hash,
//                          no batching or yielding. A large `count` blocks the event loop, so
//                          every other request (incl. /healthz) stalls during it.
//
// Structured logging (set up by hand, no third-party installer): pino, JSON lines to stdout,
// correlation id per request, redacted auth/secret fields, structured business events.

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

// --- BUG 1: unbounded in-memory retention (a real memory leak). -------------------------------
const _retained = [];

// --- BUG 2: a "payment gateway" call with a tiny concurrency ceiling and no timeout or
// circuit breaker. A burst of real concurrent traffic queues and times out. -------------------
const PAY_MAX_CONCURRENT = 2;
const PAY_LATENCY_MS = 3000;
const PAY_QUEUE_TIMEOUT_MS = 2000;
let payInFlight = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callPaymentGateway() {
  const waitStarted = Date.now();
  while (payInFlight >= PAY_MAX_CONCURRENT) {
    if (Date.now() - waitStarted > PAY_QUEUE_TIMEOUT_MS) {
      throw new Error("payment gateway queue timeout: no free slot");
    }
    await sleep(50);
  }
  payInFlight += 1;
  try {
    await sleep(PAY_LATENCY_MS);
  } finally {
    payInFlight -= 1;
  }
}

// --- BUG 3: a synchronous, non-yielding per-item hash. Blocks the Node event loop for the
// whole process while it runs, so unrelated requests (incl. /healthz) stall too. --------------
function blockingHash(count) {
  let digest = "";
  for (let i = 0; i < count; i += 1) {
    digest = crypto.createHash("sha256").update(digest + i).digest("hex");
  }
  return digest;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  httpLogger(req, res);
  try {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/report" && req.method === "GET") {
      const payload = crypto.randomBytes(1024 * 1024).toString("base64"); // ~1.3MB retained
      _retained.push(payload);
      req.log.info({ event: "report_generated", retained_entries: _retained.length }, "report generated");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ retained_entries: _retained.length }));
      return;
    }
    if (req.url === "/pay" && req.method === "GET") {
      try {
        await callPaymentGateway();
        req.log.info({ event: "payment_ok" }, "payment gateway call succeeded");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "approved" }));
      } catch (err) {
        req.log.error({ event: "payment_failed", reason: err.message }, "payment gateway call failed");
        if (appInsights) appInsights.defaultClient.trackException({ exception: err });
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "payment gateway unavailable" }));
      }
      return;
    }
    if (req.url === "/bulk-checkout" && req.method === "POST") {
      const raw = await readBody(req);
      let count = 100;
      try {
        count = Math.max(1, Math.min(20000000, Number(JSON.parse(raw || "{}").count) || 100));
      } catch {
        /* keep default */
      }
      const startedMs = Date.now();
      const digest = blockingHash(count);
      const durationMs = Date.now() - startedMs;
      req.log.info({ event: "bulk_checkout_completed", count, duration_ms: durationMs }, "bulk checkout processed");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ count, duration_ms: durationMs, digest: digest.slice(0, 12) }));
      return;
    }
    if (req.url === "/checkout" && req.method === "POST") {
      const orderId = crypto.randomUUID();
      req.log.info({ event: "checkout_completed", order_id: orderId, amount_cents: 2599 }, "checkout completed");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ order_id: orderId, status: "completed" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  } catch (err) {
    req.log.error({ event: "unhandled_exception", err: err.message, stack: err.stack }, "unhandled exception");
    if (appInsights) appInsights.defaultClient.trackException({ exception: err });
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal error" }));
    }
  }
});

if (SPIKE_FAULT !== "service_down") {
  const port = Number(process.env.WEBSITES_PORT || process.env.PORT || 8080);
  server.listen(port, () => {
    logger.info({ port, fault: SPIKE_FAULT }, "steadyops-repair-spike-checkout listening");
  });
} else {
  logger.warn({ fault: "service_down" }, "intentionally not starting the HTTP listener");
}
