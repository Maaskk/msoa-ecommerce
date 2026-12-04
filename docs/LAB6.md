# LAB6 · Containerization of Microservices

## 1–3 · From manual deployment to containers

A VM per service would bundle a working environment and isolate services. Each VM would also need a guest OS, patched independently, and reserved memory and disk. Starting a VM boots that OS and adding replicas repeats that cost. Containers package the application, runtime and dependencies into independent images. They share the Docker host kernel and start as processes. The services still have separate processes, namespaces and data volumes. VMs can be appropriate when separate kernels or a stronger isolation boundary are needed.

## 4–9 · Build each service independently

The backend uses Node.js 24 with built-in SQLite. Dependencies are pinned in the workspace lockfile and include Express for the Gateway and Registry, grpc-js and its Protobuf loader for Orders and Inventory, amqplib for RabbitMQ, and KafkaJS for Kafka. The Debian slim Node base provides compatible Node binaries without a full development image.

| Image suffix | Owner / responsibility | Internal ports | Relevant files or dependencies |
| --- | --- | --- | --- |
| auth | Hamza Elhaddaji | 8081 | Auth entry point, shared runtime, SQLite |
| catalog | Israa Sekkat | 8082 | Catalog entry point, products and pricebook seeds, SQLite |
| inventory | Mouhcine Ayar | 8083, 50051 | Inventory entry point, product seed, Protobuf and gRPC server, SQLite |
| orders | Ossama Ashad | 8084 | Orders entry point, Inventory gRPC client, Kafka and SQLite outbox |
| payments | Rahil Msouhli | 8085 | Payments entry point, RabbitMQ and Kafka publishers, SQLite outbox |
| shipping | Mohamed Amine Karany | 8086 | Shipping entry point, RabbitMQ consumer, Kafka and SQLite |
| analytics | Team infrastructure | 8087 | Kafka consumer, request logs and SQLite projections |
| gateway | Team infrastructure | 8080 | Express router, discovery client and request logging |
| registry | Team infrastructure | 8079 | Express lease and registration API |
| frontend | Team storefront | 80 | Vite build served by Nginx |

Each backend Dockerfile starts with `FROM node:24-bookworm-slim` and uses `WORKDIR /app`. It copies the package manifests first, runs `npm ci --omit=dev`, then copies its entry point and the project files it needs. Editing a service does not invalidate the dependency layer. The shared [.dockerignore](../.dockerignore) allowlist leaves Git history, local databases, environment files, node_modules and verification artifacts out of the build contexts. Backend processes run as the image’s unprivileged `node` user.

`EXPOSE` documents the listening port. A host can reach it only through a published port, such as `-p 127.0.0.1:8082:8082`. The exec-form `CMD` starts the relevant Node entry point. The JavaScript backend runs directly. The storefront uses a multi-stage build so its final image contains Nginx and the static build instead of Node and the build dependencies.

From the repository root, build and run a single image. Catalog can answer REST requests without the brokers.

```sh
docker build -f backend/services/catalog/Dockerfile -t msoa-catalog:lab6-local .
docker run --rm -d --name msoa-catalog-demo \
  -e INTERNAL_KEY="$(openssl rand -hex 32)" -p 127.0.0.1:8082:8082 msoa-catalog:lab6-local
curl -fsS http://127.0.0.1:8082/products/1
docker stop msoa-catalog-demo
```

## 10–13 · Registry deployment and validation

The primary [compose.yaml](../compose.yaml) uses published images. It requires Docker Compose and a local `.env`. Generate keys once per machine and keep the values while reusing the same volumes. The broker password should be hex so it can be embedded in the AMQP URL.

```sh
umask 077
printf 'MSOA_INTERNAL_KEY=%s\nMSOA_RABBITMQ_PASSWORD=%s\n' \
  "$(openssl rand -hex 32)" "$(openssl rand -hex 24)" > .env
docker compose config --quiet
docker compose up -d --pull missing --wait
```

The stack uses ten individually named application images and upstream Apache Kafka and RabbitMQ images. The default image prefix points to GitHub Container Registry. Use `docker login ghcr.io` with an account that can read the packages if required. The class handout names Docker Hub. A team member with Docker Hub access can use the same Compose file with a different prefix and push their service individually.

```sh
docker login
export MSOA_IMAGE_PREFIX=docker.io/YOUR_DOCKER_HUB_USER/msoa-
docker compose -f compose.yaml -f compose.build.yaml build orders
docker compose -f compose.yaml -f compose.build.yaml push orders
docker pull "${MSOA_IMAGE_PREFIX}orders:lab6-v1"
```

The ten images published to GHCR currently require package access. Teammates can also download the [LAB6 release](https://github.com/Maaskk/msoa-ecommerce/releases/tag/lab6-v1), load its Linux/amd64 archive using `docker load -i msoa-lab6-images-amd64.tar.gz`, and run the same Compose deployment. The release includes the Compose file and a SHA-256 checksum. Kafka and RabbitMQ are pulled from their upstream registries.

A single common prefix covers one registry namespace. If each member publishes to a different Docker Hub account, set the six corresponding `image:` values to their actual full tags in a deployment override file. Each collaborator can retrieve their colleague’s image before deploying. A printed command does not substitute for a successful pull.

Compose gives each service a DNS name on its network. `localhost` inside a container points to that container. Orders uses `inventory:50051`, Kafka clients use `kafka:9092`, and Payments and Shipping use `rabbitmq:5672`. HTTP services still advertise their locations to Registry and the Gateway still looks them up by logical name. Only Storefront and Gateway publish host ports, both on loopback. The Storefront proxies browser API requests to the Gateway so clients use the same origin.

Seven separate volumes retain the seven SQLite databases. Kafka keeps its event log and RabbitMQ its durable queue data in their own volumes. Registry leases are temporary and services register again when needed. `docker compose down` retains volumes. Removing volumes deletes the stored demo data.

Show the container and image list, then run the integration check. It uses Docker Compose, Node.js 24 and the demo account. It temporarily relocates Catalog, stops Shipping, and replaces Orders in the demo stack.

```sh
docker compose ps
docker compose images
node tests/lab6.mjs
```

For a 60-second demonstration, open the storefront at <http://127.0.0.1:5173>, show Orders and Inventory as separate images, then use the [browser capture](../evidence/lab6-storefront.png) and [recorded checks](../evidence/lab6-verification.json) to explain relocation, gRPC checkout, RabbitMQ queueing and Kafka events. If the host ports are busy, set `MSOA_UI_PORT` or `MSOA_GATEWAY_PORT` in `.env` before starting.
