FROM node:24-alpine AS build
WORKDIR /app

RUN npm i -g pnpm@9
COPY pnpm-lock.yaml package.json ./
RUN pnpm install --frozen-lockfile
COPY . .
# Bun runs the node-server build. Nitro's own bun preset ignores slow clients and fills the memory.
RUN pnpm build

FROM oven/bun:1.4.5-alpine AS production
WORKDIR /app

EXPOSE 3000
ENV NODE_ENV=production
# Bun queues every fetch above 256 at a time, and a slow viewer holds one for minutes.
ENV BUN_CONFIG_MAX_HTTP_REQUESTS=8192
COPY --from=build /app/.output ./.output

USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:3000/

CMD ["bun", ".output/server/index.mjs"]
