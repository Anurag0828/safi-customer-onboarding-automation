FROM node:22.14.0-alpine@sha256:9bef0ef1e268f60627da9ba7d7605e8831d5b56ad07487d24d1aa386336d1944

WORKDIR /app
COPY deploy/validator/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY deploy/validator/server.js ./server.js
COPY schemas /app/schemas
COPY template /app/template

EXPOSE 3001
USER node
CMD ["node", "server.js"]
