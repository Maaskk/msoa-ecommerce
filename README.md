# E-commerce microservices · LAB2 to LAB6

One repository for the six independently deployed business services, their REST contracts, gRPC, RabbitMQ and Kafka communication, server-side service discovery and the Docker deployment.

## LAB6 · Run the containerized platform

- [Containerization answers and demo](docs/LAB6.md)
- [Deployment with published images](compose.yaml)
- [Build from this repository](compose.build.yaml)
- [Docker integration checks](tests/lab6.mjs)

Set up the two local secrets as shown in the [LAB6 guide](docs/LAB6.md#1013--registry-deployment-and-validation). Then start the stack from images or build each one locally.

```sh
docker compose up -d --pull missing --wait
```

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build --wait
```

Open the [storefront](http://127.0.0.1:5173). The sample login is `demo@msoa.shop` / `demo123`. The [gateway health endpoint](http://127.0.0.1:8080/health) is available independently.

The original [LAB2 team packages](history/lab2) and [standalone Orders service](history/standalone-orders) are included with their Git histories. The active implementation is under [backend](backend), [frontend](frontend) and [contracts](contracts). LAB3, LAB4 and LAB5 changes remain in the main history.

---

## LAB5 · Gateway and Service Discovery

The frontend sends REST requests to one Node.js/Express gateway. The gateway maps each path to a logical service name, asks the registry for active instances, and forwards the request. The six business services and Analytics run as separate processes.

```text
Browser → API Gateway → selected service instance
              ↓                    │
         Service Registry ← registration and heartbeats
```

## Why server-side discovery

With fixed addresses in gateway rules, moving a service breaks routing until the gateway configuration is updated and deployed. Here the route for `/products` names `catalog`. Catalog advertises its current host and port when it starts, so the browser URL and route stay the same when Catalog moves. Express handles the gateway and registry HTTP endpoints, and Node streams requests and responses through the reverse proxy.

The gateway rotates among registered instances of the same service. Gracefully stopped instances deregister immediately. A crashed instance disappears when its lease expires, so a request can fail during that interval. The demo uses an in-memory registry and a single gateway. For production, both would need redundancy, and replicated stateful services would need a shared or replicated data store.

## Project team

| Member | E-commerce service |
| --- | --- |
| Ossama Ashad | Orders |
| Hamza Elhaddaji | Auth |
| Israa Sekkat | Catalog |
| Mouhcine Ayar | Inventory |
| Rahil Msouhli | Payments |
| Mohamed Amine Karany | Shipping |

The service ownership follows the [LAB2 architecture](docs/LAB2_Architecture.md). See [LAB4 team responsibilities](#team-responsibilities-and-demo) for the communication demos.

## Run LAB5 locally

Requires Node.js 24+, npm, and Docker Compose. If RabbitMQ and Kafka for LAB4 are already running, reuse them.

```sh
npm ci
docker compose -f compose.lab4.yml up -d
npm run start:lab5
```

The gateway listens at `http://127.0.0.1:8080`. The registry listens at port 8079 and restricts its service endpoints to the stack's internal key. Each service registers on startup and renews its lease with heartbeats.

```sh
npm ci --prefix frontend
npm run dev --prefix frontend
```

Open the local frontend URL printed by Vite. The sample login is `demo@msoa.shop` / `demo123`. The frontend uses the gateway by default. Set `VITE_GATEWAY_URL` to point it at a different gateway.

## Demonstrate the lab

```sh
npm run test:lab5
```

1. **Routing and relocation.** Request `GET /products/1` via the gateway. The test restarts Catalog on another port, waits for registration, and requests the same gateway URL again. The response is HTTP 200.
2. **Load balancing.** Start a second Catalog instance. Successive requests alternate between `catalog-a` and `catalog-b` in the `X-Service-Instance` response header. The test terminates a replica and confirms its lease expires.
3. **Analytics.** The gateway records request ID, method, path, device type, status and timing, and forwards those records to Analytics for SQLite persistence. The report checks below return HTTP 200 for desktop and 403 for mobile by default. Set `ANALYTICS_REPORT_DEVICE=mobile` to reverse the demo policy. Device classification uses browser headers and can be spoofed.
4. **LAB4 compatibility.** The test checks out through the gateway after moving Catalog, verifies Inventory over gRPC, pays and processes shipment through RabbitMQ, and reads the order, payment and shipping events in Analytics from Kafka. Existing REST paths are preserved.

```sh
curl -i http://127.0.0.1:8080/products/1
curl -i -A 'Mozilla/5.0 (X11; Linux x86_64)' http://127.0.0.1:8080/api/analytics/requests
curl -i -A 'Mozilla/5.0 (iPhone; Mobile)' http://127.0.0.1:8080/api/analytics/summary
```

See the [recorded test results](evidence/lab5-verification.json), [gateway](backend/infrastructure/gateway.mjs) and [registry](backend/infrastructure/registry.mjs). The registry exposes `POST /registry/services` for registration and `GET /registry/services/:name` for active addresses. Lease renewals and deregistration use `PUT` and `DELETE` on `/registry/services/:name/:instanceId`.

---

## LAB4 · Inter-service communication

This lab extends the six e-commerce services from [LAB3](https://github.com/Maaskk/msoa-lab3-api-contracts). The frontend and the existing REST contracts still use the same endpoints. A seventh service, Analytics, reads historical business events in LAB4 mode.

| Scenario | Integration | What to demonstrate |
| --- | --- | --- |
| Check stock during checkout | Orders → Inventory over gRPC | Available stock allows checkout; insufficient stock returns HTTP 409. |
| Prepare shipment after payment | Payments → RabbitMQ → Shipping | Pay while Shipping is offline, then start it and observe the queued request being processed. |
| Retain and replay business events | Orders, Payments and Shipping → Kafka → Analytics | Start a new consumer group after an order and recover its three historical events. |

### Team responsibilities and demo

The six LAB2 service owners are grouped into three pairs for the LAB4 demo. The first two pairs cover the services directly involved in each interaction. The third pair presents the shared event pipeline and the new Analytics service.

| Team member | LAB4 responsibility | What to show |
| --- | --- | --- |
| **Ossama Ashad** | **gRPC · Orders client** | Show where checkout calls `CheckStock` before reserving items. Try an available quantity and an excessive one. Explain that the check reads stock and the reservation transaction deducts it. [Orders service](backend/services/orders/index.mjs) |
| **Mouhcine Ayar** | **gRPC · Inventory server** | Show the Protobuf request and reply, then trace how Inventory returns `available` from its stock records. Explain how the reservation transaction prevents overselling. [Protobuf contract](contracts/inventory.proto) · [Inventory service](backend/services/inventory/index.mjs) |
| **Rahil Msouhli** | **RabbitMQ · Payments publisher** | Show where Payments saves the successful payment and its outgoing shipment request together. Demonstrate that checkout succeeds while Shipping is offline. [Payments service](backend/services/payments/index.mjs) · [Outbox](backend/communication/outbox.mjs) |
| **Mohamed Amine Karany** | **RabbitMQ · Shipping consumer** | Show the request waiting in the queue. Start Shipping and verify that it creates one shipment, acknowledges the request, and handles a duplicate delivery without creating a second shipment. [Shipping service](backend/services/shipping/index.mjs) · [RabbitMQ transport](backend/communication/rabbitmq.mjs) |
| **Hamza Elhaddaji** | **Kafka · Event publishing** | Show which services publish `order.created`, `payment.captured`, and `shipment.prepared`. Explain the shared event fields, the order ID as message key, and the seven-day topic retention. [Kafka transport](backend/communication/kafka.mjs) · [Event contract](docs/LAB4.md#3-event-retention-and-replay) |
| **Israa Sekkat** | **Kafka · Analytics and replay** | Show Analytics reading the events from an order that ran before it started. Start a second instance with a fresh consumer group and verify that it reads the same history. [Analytics service](backend/services/analytics/index.mjs) · [Replay instructions](#run-lab4-locally) |

The [LAB4 integration test](tests/lab4.mjs) demonstrates all three scenarios.

### Run LAB4 locally

Requires Node.js 24+, npm and Docker Compose.

```sh
npm ci
docker compose -f compose.lab4.yml up -d
INTERNAL_KEY=local-lab4-demo-key-32-characters npm run start:lab4
```

The six REST services listen on ports 8081–8086, Analytics on 8087, gRPC on 50051, RabbitMQ on 5672 and Kafka on 9092. The brokers and gRPC endpoint bind to loopback for this lab. The fixed credentials above and the Compose broker credentials are for local demonstration.

To use the inherited frontend, run `npm ci --prefix frontend` and `VITE_DIRECT_SERVICES=1 npm run dev --prefix frontend` in another terminal. The sample login is `demo@msoa.shop` / `demo123`. After placing and paying for an order, inspect the analytics projection.

```sh
curl -s -H 'X-Internal-Key: local-lab4-demo-key-32-characters' \
  http://127.0.0.1:8087/api/analytics/summary
```

Open a second Analytics instance with a fresh group to replay earlier events.

```sh
INTERNAL_KEY=local-lab4-demo-key-32-characters \
ANALYTICS_GROUP=msoa-demo-replay PORT=8088 \
node backend/services/analytics/index.mjs
```

Query the same summary endpoint on port 8088. Use a new group name on each fresh replay. A group with saved offsets resumes its position. Broker data persists in the Compose volumes.

### Verify LAB4

```sh
npm test
npm run test:lab4
```

The first command runs the existing contract, integration and Postman checks. The second uses real gRPC, RabbitMQ and Kafka and tests recovery and replay. See the [recorded results](evidence/lab4-verification.txt) and [analysis and communication contracts](docs/LAB4.md).
