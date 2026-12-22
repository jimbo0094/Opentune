FROM node:22-alpine

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY youtube.mjs mediaProxy.mjs handler.mjs server.mjs ./

ENV HOST=0.0.0.0
ENV PORT=8791

EXPOSE 8791

CMD ["node", "server.mjs"]
