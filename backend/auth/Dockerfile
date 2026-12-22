FROM node:26-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY prisma ./prisma
COPY prisma.config.js ./
COPY backend ./backend
RUN npm run db:generate && npm run inventory:generate
COPY scripts/init-kafka.js ./scripts/
COPY infra/*.mjs ./infra/
COPY infra/kafka/replay.mjs ./infra/kafka/

USER node
CMD ["node","--env-file=/run/private/env","backend/server.js"]
