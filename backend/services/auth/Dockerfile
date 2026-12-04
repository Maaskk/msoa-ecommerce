FROM node:24-bookworm-slim
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

ENV NODE_ENV=production
COPY backend/shared/ backend/shared/
COPY backend/infrastructure/registration.mjs backend/infrastructure/registration.mjs
COPY backend/services/auth/index.mjs backend/services/auth/index.mjs

RUN mkdir -p /data && chown node:node /data
ENV HOST=0.0.0.0 DATA_DIR=/data
USER node
EXPOSE 8081
CMD ["node", "backend/services/auth/index.mjs"]
