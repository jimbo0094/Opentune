# syntax=docker/dockerfile:1

FROM node:22-slim AS builder
WORKDIR /workspace

RUN npm install -g pnpm@12.11.2

# Copy workspace manifests & patches first for optimal Docker layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY patches ./patches
COPY shared/package.json ./shared/package.json
COPY app/package.json ./app/package.json
COPY extension/package.json ./extension/package.json

RUN pnpm install --frozen-lockfile --filter @opentune/app...

# Copy only the packages needed to build the web player
COPY shared ./shared
COPY app ./app

ENV OPENTUNE_WEB_BASE=/
RUN pnpm --filter @opentune/app build

FROM nginx:1.27-alpine AS runtime

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /workspace/app/dist /usr/share/nginx/html

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
