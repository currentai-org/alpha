FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY backup.mjs sigv4.mjs ./
USER node
CMD ["node", "backup.mjs"]
