FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
WORKDIR /app
COPY package.json package-lock.json ./
# npm is needed only to install; the backup itself runs on node alone, so the bundled npm (and its own
# dependencies) is removed rather than shipped.
RUN npm ci --omit=dev && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY backup.mjs sigv4.mjs ./
USER node
CMD ["node", "backup.mjs"]
