FROM node:24-bookworm-slim
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

ENV NODE_ENV=production
COPY backend/shared/ backend/shared/
COPY backend/infrastructure/registration.mjs backend/infrastructure/registration.mjs
COPY backend/infrastructure/gateway.mjs backend/infrastructure/gateway.mjs

ENV INFRA_HOST=0.0.0.0
USER node
EXPOSE 8080
CMD ["node", "backend/infrastructure/gateway.mjs"]
