import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const services = ["auth", "catalog", "inventory", "orders", "payments", "shipping", "analytics"];
const desktop = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";
const mobile = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile";
const observed = [];
const compose = (args, extra = {}) => execFileSync("docker", ["compose", ...args], {
  encoding: "utf8", env: { ...process.env, ...extra }, timeout: 90_000,
}).trim();

function publishedPort(service, internalPort) {
  return compose(["port", service, String(internalPort)]).split(":").at(-1);
}

const gateway = "http://127.0.0.1:" + publishedPort("gateway", 8080);
const storefront = "http://127.0.0.1:" + publishedPort("frontend", 80);
const gatewayContainer = compose(["ps", "-q", "gateway"]);

async function request(path, { body, headers = {}, expected = 200, base = gateway } = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "User-Agent": desktop, "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(6000),
  });
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  return { data, instance: response.headers.get("x-service-instance") };
}

async function until(label, check) {
  let failure;
  for (let attempt = 0; attempt < 40; attempt++) {
    try { return await check(); } catch (error) { failure = error; }
    await setTimeout(750);
  }
  throw new Error(label, { cause: failure });
}

function record(test, details) {
  observed.push({ test, result: "PASS", details });
  console.log("PASS", test, JSON.stringify(details));
}

function registryOrigins() {
  const query = `
    const names = JSON.parse(process.argv[1]);
    const headers = { "X-Internal-Key": process.env.INTERNAL_KEY };
    Promise.all(names.map(async name => {
      const response = await fetch(process.env.REGISTRY_URL + "/registry/services/" + name, { headers });
      if (!response.ok) throw Error(name + " returned " + response.status);
      const { instances } = await response.json();
      return [name, instances.map(i => i.origin)];
    })).then(rows => console.log(JSON.stringify(Object.fromEntries(rows)))).catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  return JSON.parse(compose(["exec", "-T", "gateway", "node", "-e", query, JSON.stringify(services)]));
}

const ready = await until("Seven independent app registrations", () => {
  const active = registryOrigins();
  for (const service of services) assert.equal(active[service].length, 1, service);
  return active;
});
const product = await request("/products/1");
assert.equal(product.data.id, 1);
const containers = compose(["ps", "-q", ...services, "registry", "gateway", "frontend"]).split("\n");
assert.equal(containers.length, 10);
const imageIds = new Set(execFileSync("docker", ["inspect", "--format", "{{.Image}}", ...containers], {
  encoding: "utf8", timeout: 10_000,
}).trim().split("\n"));
assert.equal(imageIds.size, 10);
record("Independent application images and service discovery", { images: imageIds.size, registrations: ready });

const page = await fetch(storefront, { signal: AbortSignal.timeout(6000) });
const html = await page.text();
assert.equal(page.status, 200);
const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
assert(asset, "Expected a built Vite asset");
assert.equal((await fetch(storefront + asset, { signal: AbortSignal.timeout(6000) })).status, 200);
assert.equal((await request("/gateway/products/1", { base: storefront })).data.id, 1);
assert.equal((await request("/api/v2/products/1")).data.id, 1);
record("Built storefront and v1/v2 REST via the container gateway", { productId: 1, frontendAsset: asset });

const movedPort = ready.catalog[0].endsWith(":8182") ? "8282" : "8182";
const recreate = ["up", "-d", "--no-deps", "--force-recreate", "--wait", "catalog"];
try {
  compose(recreate, { MSOA_CATALOG_PORT: movedPort });
  const relocated = await until("Catalog re-registered on its new port", () => {
    const origins = registryOrigins();
    assert.deepEqual(origins.catalog, ["http://catalog:" + movedPort]);
    return origins.catalog[0];
  });
  assert.deepEqual((await request("/products/1")).data, product.data);
  assert.equal(compose(["ps", "-q", "gateway"]), gatewayContainer);
  record("Catalog relocation keeps the same gateway container and client URL", {
    before: ready.catalog[0], after: relocated, path: "/products/1",
  });
} finally {
  compose(recreate);
  await until("Catalog restored", () => assert.deepEqual(registryOrigins().catalog, ready.catalog));
}

const login = (await request("/api/auth/login", { body: { email: "demo@msoa.shop", password: "demo123" } })).data;
const headers = { Authorization: "Bearer " + login.token };
const checkout = quantity => request("/api/orders", { headers, expected: quantity > 1 ? 409 : 200, body: {
  userId: login.user.id,
  customer: { name: "LAB6 Demo", address: "123 Test Street", city: "Casablanca" },
  items: [{ productId: 1, quantity }],
} });
await checkout(9999);
const order = (await checkout(1)).data;
assert.equal(order.status, "PENDING_PAYMENT");
record("Orders calls Inventory gRPC", { excessiveQuantity: 409, order: order.status });

try {
  compose(["stop", "shipping"]);
  const payment = (await request("/api/payments", { headers, body: { orderId: order.id, method: "CARD" } })).data;
  assert.equal(payment.status, "SUCCESS");
  await until("RabbitMQ has a queued shipment", () => {
    const rows = compose(["exec", "-T", "rabbitmq", "rabbitmqctl", "-q", "list_queues", "name", "messages_ready"]);
    assert(rows.split("\n").some(row => {
      const [name, count] = row.trim().split(/\s+/);
      return name === "msoa.shipping.prepare.v1" && Number(count) > 0;
    }), "Shipment is not queued yet");
  });
} finally {
  compose(["up", "-d", "--no-deps", "--wait", "shipping"]);
}
await until("Queued shipment processed", async () => {
  const shipment = (await request("/api/shipments/order/" + order.id, { headers })).data;
  assert.equal(shipment.status, "PREPARING");
});
record("RabbitMQ queues payment work while Shipping is stopped", { shipment: "PREPARING" });

const events = await until("Kafka Analytics projection has all three events", async () => {
  const { data } = await request("/api/analytics/events");
  const types = data.filter(event => event.orderId === order.id).map(event => event.type).sort();
  assert.deepEqual(types, ["order.created", "payment.captured", "shipment.prepared"]);
  return types;
});
await request("/api/analytics/summary", { headers: { "User-Agent": mobile }, expected: 403 });
await until("Analytics captured gateway requests", async () => {
  const { data } = await request("/api/analytics/requests");
  assert(data.some(row => row.path === "/api/analytics/summary" && row.deviceType === "mobile" && row.status === 403));
});
record("Kafka projection and Analytics device controls", { events, desktop: 200, mobile: 403 });

compose(["up", "-d", "--no-deps", "--force-recreate", "--wait", "orders"]);
const persisted = await until("Order stored after container replacement", async () => (
  await request("/api/orders/" + order.id, { headers })
).data);
assert.equal(persisted.id, order.id);
record("Orders SQLite volume survives container replacement", { orderId: order.id, status: persisted.status });

mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/lab6-verification.json", JSON.stringify({
  observedAt: new Date().toISOString(), gateway, storefront, results: observed,
}, null, 2) + "\n");
