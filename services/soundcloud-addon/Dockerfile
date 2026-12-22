FROM node:22-alpine

WORKDIR /app
COPY package.json soundcloud.mjs handler.mjs server.mjs liked-cover.jpg ./

ENV HOST=0.0.0.0
ENV PORT=8790

EXPOSE 8790

CMD ["node", "server.mjs"]
