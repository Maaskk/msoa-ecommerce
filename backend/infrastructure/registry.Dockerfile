FROM node:24-bookworm-slim
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

ENV NODE_ENV=production
COPY backend/shared/ backend/shared/
COPY backend/infrastructure/registration.mjs backend/infrastructure/registration.mjs
COPY backend/infrastructure/registry.mjs backend/infrastructure/registry.mjs

ENV INFRA_HOST=0.0.0.0
USER node
EXPOSE 8079
CMD ["node", "backend/infrastructure/registry.mjs"]
