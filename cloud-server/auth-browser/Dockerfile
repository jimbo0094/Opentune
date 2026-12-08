# syntax=docker/dockerfile:1

# Matches playwright-core version in package.json so the pre-installed Chromium + Xvfb are used with zero extra download.
FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001
ENV MAX_SESSIONS=2
ENV SESSION_TTL_MS=180000

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server.mjs ./

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["xvfb-run", "--auto-servernum", "--server-args=-screen 0 1280x960x24 -nolisten tcp", "node", "server.mjs"]
