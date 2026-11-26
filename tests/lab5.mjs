import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Kafka, logLevel } from "kafkajs";
import amqp from "amqplib";

const names = ["auth", "catalog", "inventory", "orders", "payments", "shipping", "analytics"];
const reserve = [];
async function allocate() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  reserve.push(socket);
  return socket.address().port;
}
const ports = Object.fromEntries(await Promise.all([...names, "registry", "gateway", "grpc", "moved", "replica"]
  .map(async name => [name, await allocate()])));
for (const socket of reserve) socket.close();

const directory = mkdtempSync(join(tmpdir(), "lab5-"));
const run = randomUUID().slice(0, 8);
const key = randomBytes(32).toString("hex");
const gateway = `http://127.0.0.1:${ports.gateway}`;
const registry = `http://127.0.0.1:${ports.registry}`;
const queue = "msoa.shipping.lab5-test." + run;
const topic = "msoa.business-events.lab5-test." + run;
const group = "msoa-analytics-lab5-test-" + run;
const env = { ...process.env, LAB4: "1", DATA_DIR: directory, INTERNAL_KEY: key, REGISTRY_URL: registry,
  GATEWAY_INTERNAL_URL: gateway, GATEWAY_PORT: String(ports.gateway), REGISTRY_PORT: String(ports.registry),
  REGISTRY_TTL_MS: "2400", ANALYTICS_REPORT_DEVICE: "desktop", KAFKA_TOPIC: topic, ANALYTICS_GROUP: group,
  RABBITMQ_QUEUE: queue, INVENTORY_GRPC_ADDRESS: `127.0.0.1:${ports.grpc}` };
const children = [];
const evidence = [];
let logs = "";
const desktop = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148";
const internal = { "X-Internal-Key": key };

function start(path, options = {}) {
  const child = spawn(process.execPath, [path], { env: { ...env, ...options }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", b => { logs += b; });
  child.stderr.on("data", b => { logs += b; });
  children.push(child);
  return child;
}

function startService(name, port = ports[name], instance = name + "-a") {
  return start(`backend/services/${name}/index.mjs`, { PORT: String(port), INSTANCE_ID: instance });
}

async function stop(child, signal = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  const timer = globalThis.setTimeout(() => child.kill("SIGKILL"), 4000).unref();
  try { child.kill(signal); await exited; } finally { clearTimeout(timer); }
}

async function request(base, path, { body, headers = {}, expected = 200, method } = {}) {
  const response = await fetch(base + path, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: { "User-Agent": desktop, "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(4500),
  });
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  return { data, headers: response.headers };
}

const get = (path, options) => request(gateway, path, options);
const discover = async (name) => (await request(registry, "/registry/services/" + name, { headers: internal })).data.instances;
async function until(label, test) {
  let latest;
  for (let attempt = 0; attempt < 80; attempt++) {
    try { return await test(); } catch (error) { latest = error; }
    await setTimeout(200);
  }
  throw new Error(label, { cause: latest });
}

function pass(test, details = {}) {
  const entry = { test, status: "PASS", ...details };
  evidence.push(entry);
  console.log("PASS", test, JSON.stringify(details));
}

try {
  start("backend/infrastructure/registry.mjs");
  start("backend/infrastructure/gateway.mjs");
  let catalog;
  for (const name of names) {
    const child = startService(name);
    if (name === "catalog") catalog = child;
  }
  await until("All seven registrations", async () => {
    for (const name of names) assert.equal((await discover(name)).length, 1, name);
  });

  const route = "/products/1";
  const original = (await discover("catalog"))[0];
  const first = await get(route);
  assert.equal(first.data.id, 1);
  assert.equal(first.headers.get("x-service-instance"), "catalog-a");
  // Confirm public requests cannot invoke a private route using a forged credential.
  await get("/_services/catalog/products/1", { headers: { "X-Internal-Key": "forged" }, expected: 403 });
  await get("/api/inventory/release", { headers: { "X-Internal-Key": key },
    body: { items: [{ productId: 1, quantity: 1 }] }, expected: 403 });
  pass("Gateway reverse proxies REST and protects private forwarding", { clientPath: route, instance: original.origin });

  await stop(catalog);
  await get(route, { expected: 503 });
  startService("catalog", ports.moved);
  const relocated = await until("Relocated address registered", async () => {
    const list = await discover("catalog");
    assert.equal(list.length, 1);
    assert.equal(list[0].origin, `http://127.0.0.1:${ports.moved}`);
    return list[0];
  });
  const after = await get(route);
  assert.deepEqual(after.data, first.data);
  assert.equal(after.headers.get("x-service-instance"), "catalog-a");
  pass("Catalog relocates with the same gateway, client URL and routing rule",
    { clientPath: route, before: original.origin, after: relocated.origin, outcome: 200 });

  const replica = startService("catalog", ports.replica, "catalog-b");
  await until("Replica registered", async () => assert.equal((await discover("catalog")).length, 2));
  const picked = [];
  for (let i = 0; i < 4; i++) picked.push((await get(route)).headers.get("x-service-instance"));
  assert.notEqual(picked[0], picked[1]);
  assert.equal(picked[0], picked[2]);
  assert.equal(picked[1], picked[3]);
  await stop(replica, "SIGKILL");
  await until("Dead replica lease expired", async () => assert.equal((await discover("catalog")).length, 1));
  assert.equal((await get(route)).headers.get("x-service-instance"), "catalog-a");
  pass("Round-robin uses two instances and stale replicas expire", { sequence: picked, afterExpiration: "catalog-a" });

  const login = (await get("/api/auth/login", { body: { email: "demo@msoa.shop", password: "demo123" } })).data;
  const auth = { Authorization: "Bearer " + login.token };
  const order = (await get("/api/orders", { headers: auth, body: {
    userId: login.user.id,
    customer: { name: "LAB5 Demo", address: "123 Test Street", city: "Casablanca" },
    items: [{ productId: 1, quantity: 1 }],
  } })).data;
  assert.equal(order.status, "PENDING_PAYMENT");
  const payment = (await get("/api/payments", { headers: auth, body: { orderId: order.id, method: "CARD" } })).data;
  assert.equal(payment.status, "SUCCESS");
  await until("Shipment reached through RabbitMQ", async () => {
    const shipment = (await get("/api/shipments/order/" + order.id, { headers: auth })).data;
    assert.equal(shipment.status, "PREPARING");
  });
  const events = await until("Kafka analytics events", async () => {
    const result = (await get("/api/analytics/events")).data
      .filter(event => event.orderId === order.id).map(event => event.type).sort();
    assert.deepEqual(result, ["order.created", "payment.captured", "shipment.prepared"]);
    return result;
  });
  pass("Orders uses relocated Catalog and preserves gRPC, RabbitMQ and Kafka flows",
    { checkout: order.status, payment: payment.status, shipment: "PREPARING", events });

  const blocked = await get("/api/analytics/summary", { headers: { "User-Agent": phone }, expected: 403 });
  assert.equal(blocked.data.deviceType, "mobile");
  const desktopReport = await get("/api/analytics/summary");
  assert.equal(desktopReport.data.groupId, group);
  await until("Logged mobile attempt and successful checkout", async () => {
    const entries = (await get("/api/analytics/requests")).data;
    assert(entries.some(x => x.path === "/api/analytics/summary" && x.deviceType === "mobile" && x.status === 403));
    assert(entries.some(x => x.path === "/api/orders" && x.method === "POST" && x.status === 200));
  });
  pass("Analytics allows desktop reports, denies mobile, and records incoming requests",
    { desktopStatus: 200, mobileStatus: 403, loggedPaths: ["/api/orders", "/api/analytics/summary"] });

  mkdirSync("evidence", { recursive: true });
  writeFileSync("evidence/lab5-verification.json", JSON.stringify({ observedAt: new Date().toISOString(), gateway, results: evidence }, null, 2) + "\n");
} catch (error) {
  console.error(error, logs.slice(-6000));
  process.exitCode = 1;
} finally {
  await Promise.all(children.map(child => stop(child)));
  rmSync(directory, { recursive: true, force: true });
  let rabbit;
  try {
    rabbit = await amqp.connect(process.env.RABBITMQ_URL || "amqp://lab4:lab4-local@127.0.0.1:5672", { timeout: 2000 });
    rabbit.on("error", () => {});
    const ch = await rabbit.createChannel();
    await ch.deleteQueue(queue);
    await ch.deleteQueue(queue + ".dead");
  } catch {} finally { await rabbit?.close().catch(() => {}); }
  const admin = new Kafka({ brokers: (process.env.KAFKA_BROKERS || "127.0.0.1:9092").split(","),
    logLevel: logLevel.NOTHING, retry: { retries: 0 }, connectionTimeout: 1200, requestTimeout: 2000 }).admin();
  try {
    await admin.connect();
    await admin.deleteTopics({ topics: [topic] });
    await admin.deleteGroups([group]);
  } catch {} finally { await admin.disconnect().catch(() => {}); }
}
