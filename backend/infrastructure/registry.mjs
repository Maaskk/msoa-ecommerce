import express from "express";
import { names, secret } from "../shared/runtime.mjs";

const app = express();
const leases = new Map();
const leaseMs = Number(process.env.REGISTRY_TTL_MS ?? 15000);
const known = new Set(names);
const identifier = /^[a-zA-Z0-9_.:-]{1,120}$/;

if (!Number.isInteger(leaseMs) || leaseMs < 1000) throw new Error("Invalid REGISTRY_TTL_MS");

app.disable("x-powered-by");
app.get("/health", (_req, res) => res.json({ service: "registry", status: "UP" }));
app.use("/registry", (req, res, next) => {
  if (req.get("x-internal-key") !== secret()) return res.status(403).json({ message: "Registry credentials required" });
  next();
});
app.use(express.json({ limit: "16kb" }));

function instances(name) {
  if (!leases.has(name)) leases.set(name, new Map());
  const collection = leases.get(name);
  const now = Date.now();
  for (const [id, lease] of collection) {
    if (lease.expiresAt <= now) collection.delete(id);
  }
  return collection;
}

function serviceOrigin(host, port) {
  if (typeof host !== "string" || !/^(?:[a-zA-Z0-9.-]+|\[[\da-fA-F:]+\])$/.test(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    return new URL(`http://${host}:${port}`).origin;
  } catch {
    return null;
  }
}

app.post("/registry/services", (req, res) => {
  const { name, instanceId, leaseId, host, port } = req.body ?? {};
  const origin = serviceOrigin(host, port);
  if (!known.has(name) || typeof instanceId !== "string" || !identifier.test(instanceId) ||
      typeof leaseId !== "string" || !identifier.test(leaseId) || !origin) {
    return res.status(400).json({ message: "Expected a known service, instance ID, lease ID, host and port" });
  }
  instances(name).set(instanceId, { instanceId, leaseId, origin, expiresAt: Date.now() + leaseMs });
  res.status(201).json({ name, instanceId, origin, leaseMs });
});

app.get("/registry/services/:name", (req, res) => {
  const name = req.params.name;
  if (!known.has(name)) return res.status(404).json({ message: "Unknown service" });
  const active = [...instances(name).values()]
    .sort((a, b) => a.instanceId.localeCompare(b.instanceId))
    .map(({ instanceId, origin, expiresAt }) => ({ instanceId, origin, expiresAt }));
  res.json({ name, instances: active });
});

app.all("/registry/services/:name/:instanceId", (req, res) => {
  const { name, instanceId } = req.params;
  if (!["PUT", "DELETE"].includes(req.method)) return res.sendStatus(405);
  if (!known.has(name)) return res.sendStatus(404);
  const collection = instances(name);
  const lease = collection.get(instanceId);
  if (!lease) return res.status(404).json({ message: "Register this instance again" });
  if (lease.leaseId !== req.get("x-lease-id")) {
    return res.status(409).json({ message: "Another process holds this instance ID" });
  }
  if (req.method === "PUT") lease.expiresAt = Date.now() + leaseMs;
  else collection.delete(instanceId);
  res.sendStatus(204);
});

app.use((error, _req, res, _next) => {
  if (error.status === 400 || error.status === 413) {
    return res.status(error.status).json({ message: "Invalid registration payload" });
  }
  console.error("Registry error", error.message);
  res.status(500).json({ message: "Registry error" });
});

secret();
app.listen(Number(process.env.REGISTRY_PORT || 8079), process.env.INFRA_HOST || "127.0.0.1", () => console.log("Service registry ready"));
