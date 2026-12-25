# syntax=docker/dockerfile:1
FROM node:22-alpine

WORKDIR /app

# Railway injects PORT; HOST must be 0.0.0.0 inside a container.
# Accounts are stored under /data so a Railway volume can persist them.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    ACCOUNTS_FILE=/data/acc.json

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir -p /data

COPY server.js ./
COPY lib ./lib

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
