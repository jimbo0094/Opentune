FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY spotify.mjs handler.mjs server.mjs ./

ENV NODE_ENV=production
ENV PORT=8792

EXPOSE 8792

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8792/health || exit 1

CMD ["node", "server.mjs"]
