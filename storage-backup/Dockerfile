FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
WORKDIR /app
COPY package.json package-lock.json ./
# npm is needed only to install; the backup itself runs on node alone, so the bundled npm (and its own
# dependencies) is removed rather than shipped.
RUN npm ci --omit=dev && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY backup.mjs sigv4.mjs ./
USER node
CMD ["node", "backup.mjs"]
