import express from "express";
import { request as proxyRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { names, secret } from "../shared/runtime.mjs";

const app = express();
const registry = process.env.REGISTRY_URL || "http://127.0.0.1:8079";
const key = secret();
const allowedDevice = process.env.ANALYTICS_REPORT_DEVICE || "desktop";
if (!["desktop", "mobile"].includes(allowedDevice)) throw new Error("Invalid ANALYTICS_REPORT_DEVICE");

const publicRoutes = [
  ["/api/auth", "auth"],
  ["/api/v2/products", "catalog"],
  ["/products", "catalog"],
  ["/api/inventory", "inventory"],
  ["/api/orders", "orders"],
  ["/api/payments", "payments"],
  ["/api/shipments", "shipping"],
  ["/api/analytics", "analytics"],
];
const reports = new Set(["/api/analytics/events", "/api/analytics/summary", "/api/analytics/requests"]);
const hops = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]);
const suppressedRequestHeaders = new Set(["host", "x-internal-key", "x-lease-id", "x-request-id", "forwarded",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]);
const counters = new Map();

function cleanHeaders(headers, suppress = new Set()) {
  const connection = String(headers.connection || "").toLowerCase().split(",").map((token) => token.trim());
  return Object.fromEntries(Object.entries(headers)
    .filter(([name]) => !hops.has(name) && !suppress.has(name) && !connection.includes(name)));
}

async function resolve(service) {
  const response = await fetch(registry + "/registry/services/" + service, {
    headers: { "X-Internal-Key": key },
    signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) throw new Error("Registry lookup failed for " + service);
  return (await response.json()).instances;
}

function choose(service, candidates) {
  const offset = (counters.get(service) ?? 0) % candidates.length;
  counters.set(service, offset + 1);
  return candidates[offset];
}

function device(req) {
  const agent = req.get("user-agent") || "";
  const hint = req.get("sec-ch-ua-mobile");
  if (hint === "?1" || /Android|iPhone|iPad|iPod|Mobile/i.test(agent)) return "mobile";
  return hint === "?0" || /Windows NT|Macintosh|X11|CrOS|Linux x86/i.test(agent) ? "desktop" : "unknown";
}

function forward(req, res, target, path, internal) {
  const origin = new URL(target.origin);
  const headers = cleanHeaders(req.headers, suppressedRequestHeaders);
  headers.host = origin.host;
  headers["x-request-id"] = res.getHeader("x-request-id");
  if (internal) headers["x-internal-key"] = key;

  const upstream = proxyRequest(origin, { path, method: req.method, headers, timeout: 4000 }, (incoming) => {
    const responseHeaders = cleanHeaders(incoming.headers);
    for (const [name, value] of Object.entries(responseHeaders)) {
      if (name === "vary") res.vary(value);
      else if (!name.startsWith("access-control-") && name !== "x-request-id") res.setHeader(name, value);
    }
    res.setHeader("X-Service-Instance", target.instanceId);
    res.statusCode = incoming.statusCode;
    incoming.on("error", (error) => res.destroy(error));
    incoming.pipe(res);
  });
  upstream.once("timeout", () => upstream.destroy(Object.assign(new Error("Upstream timeout"), { code: "ETIMEDOUT" })));
  upstream.once("error", (error) => {
    if (res.headersSent) res.destroy(error);
    else if (!res.destroyed) res.status(error.code === "ETIMEDOUT" ? 504 : 502).json({ message: "Upstream service unavailable" });
  });
  req.once("aborted", () => upstream.destroy());
  res.once("close", () => { if (!res.writableFinished) upstream.destroy(); });
  req.pipe(upstream);
}

async function recordInAnalytics(entry) {
  const [instance] = await resolve("analytics");
  if (!instance) return;
  const response = await fetch(instance.origin + "/internal/analytics/requests", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Internal-Key": key },
    body: JSON.stringify(entry),
    signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) throw new Error("Analytics rejected request log");
  await response.body?.cancel();
}

app.disable("x-powered-by");
app.get("/health", (_req, res) => res.json({ service: "gateway", status: "UP" }));

app.use(async (req, res) => {
  const url = new URL(req.originalUrl, "http://gateway.local");
  const path = url.pathname;
  const requestId = randomUUID();
  const deviceType = device(req);
  const started = Date.now();
  const serviceRoute = /^\/_services\/([a-z]+)(\/.*)$/.exec(path);
  let target;

  res.setHeader("X-Request-Id", requestId);
  if (!serviceRoute) {
    res.once("finish", () => {
      const entry = { id: requestId, at: new Date(started).toISOString(), method: req.method,
        path, status: res.statusCode, deviceType, durationMs: Date.now() - started };
      console.log(JSON.stringify({ kind: "gateway_request", ...entry, instanceId: target?.instanceId }));
      void recordInAnalytics(entry).catch((error) => console.warn("Analytics log delivery:", error.message));
    });
  }

  if (serviceRoute && req.get("x-internal-key") !== key) {
    return res.status(403).json({ message: "Internal gateway credentials required" });
  }
  const origins = (process.env.CORS_ORIGINS || "http://localhost:5173,http://127.0.0.1:5173").split(",");
  const origin = req.get("origin");
  if (origin && origins.includes(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  res.vary("Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Idempotency-Key");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);

  const service = serviceRoute
    ? serviceRoute[1]
    : publicRoutes.find(([prefix]) => path === prefix || path.startsWith(prefix + "/"))?.[1];
  if (!names.includes(service)) return res.status(404).json({ message: "No matching service route" });
  let internal = Boolean(serviceRoute);
  if (!internal && service === "analytics") {
    if (req.method !== "GET" || !reports.has(path)) return res.status(404).json({ message: "Unknown Analytics report" });
    if (deviceType !== allowedDevice) {
      return res.status(403).json({ message: `Analytics reports require a ${allowedDevice} client`, deviceType });
    }
    internal = true;
  }

  try {
    const candidates = await resolve(service);
    if (!candidates.length) return res.status(503).json({ message: `No registered ${service} instance` });
    target = choose(service, candidates);
    if (!res.destroyed) forward(req, res, target, (serviceRoute ? serviceRoute[2] : path) + url.search, internal);
  } catch (error) {
    console.warn("Gateway routing:", error.message);
    if (!res.destroyed) res.status(503).json({ message: "Service discovery temporarily unavailable" });
  }
});

app.use((error, _req, res, _next) => {
  console.error("Gateway error:", error.message);
  if (!res.headersSent) res.status(500).json({ message: "Gateway error" });
});

app.listen(Number(process.env.GATEWAY_PORT || 8080), process.env.INFRA_HOST || "127.0.0.1", () => console.log("API gateway ready"));
