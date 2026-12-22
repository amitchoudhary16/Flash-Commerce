FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY storefront ./storefront
RUN npm run build
FROM nginxinc/nginx-unprivileged:1.28-alpine
COPY infra/nginx/storefront.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/storefront/dist /usr/share/nginx/html
