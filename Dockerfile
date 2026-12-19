FROM node:24-bookworm-slim

ENV NODE_ENV=production PORT=8080
WORKDIR /app

# curl is for health checks: the one below, and Coolify's own HTTP check, which runs curl
# or wget inside the container.
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY src ./src
COPY public ./public
COPY driver ./driver
COPY scripts ./scripts

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl --fail --silent --show-error --output /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

CMD ["node", "server.js"]
