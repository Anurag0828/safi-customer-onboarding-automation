FROM node:22.15.0-alpine@sha256:ad1aedbcc1b0575074a91ac146d6956476c1f9985994810e4ee02efd932a68fd

WORKDIR /app
COPY deploy/validator/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY deploy/validator/server.js ./server.js
COPY schemas /app/schemas
COPY template /app/template

EXPOSE 3001
USER node
CMD ["node", "server.js"]
