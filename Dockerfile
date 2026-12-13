FROM node:22-bookworm-slim AS development

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates chromium chromium-sandbox fonts-liberation gosu xauth xvfb \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV DATABASE_URL=file:/data/hestia.db HESTIA_DATA_DIR=/data TINI_KILL_PROCESS_GROUP=1
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM development AS verify
COPY tests ./tests
CMD ["npm", "test"]

FROM development AS runtime
RUN npm prune --omit=dev --no-audit --no-fund

COPY --chmod=755 <<'EOF' /usr/local/bin/hestia-start
#!/bin/sh
set -eu

if [ "$(id -u)" = 0 ]; then
    if ! gosu node sh -c 'test -w /data && test -x /data'; then
        chown node:node /data
        chmod 0750 /data
    fi
    exec gosu node "$0" "$@"
fi

node -e 'try { require("./dist/config").config(); } catch (error) { console.error(error.message); process.exitCode = 1; }'
./node_modules/.bin/prisma migrate deploy
exec "$@"
EOF
ENTRYPOINT ["/usr/local/bin/hestia-start"]
CMD ["xvfb-run", "-a", "node", "dist/main.js"]
