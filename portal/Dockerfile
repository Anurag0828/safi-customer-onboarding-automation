FROM node:22.15.0-alpine@sha256:ad1aedbcc1b0575074a91ac146d6956476c1f9985994810e4ee02efd932a68fd

WORKDIR /app
COPY portal/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY portal/server.js ./server.js
COPY portal/public ./public
COPY release-manifest.json ./repo-meta/release-manifest.json
COPY evidence/test-report.json ./repo-meta/evidence/test-report.json
COPY evidence/TEST_SUMMARY.md ./repo-meta/evidence/TEST_SUMMARY.md

ENV REPO_META_DIR=/app/repo-meta

EXPOSE 3000
USER node
CMD ["node", "server.js"]
