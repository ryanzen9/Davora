FROM oven/bun:1.3.13 AS bun
FROM node:24-bookworm-slim AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock ./
COPY web/package.json web/bun.lock ./web/
RUN bun install --frozen-lockfile --ignore-scripts && cd web && bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN cd web && bun run build

FROM build AS worker-build
COPY --from=node:24-bookworm /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN bun run build:worker && cp node_modules/@cloudflare/workerd-linux-*/bin/workerd /app/workerd

FROM node:24-bookworm AS base
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY LICENSE package.json ./
COPY migrations ./migrations
COPY docker/*.mjs ./docker/
ENV DAVORA_HOST=0.0.0.0 DAVORA_PORT=8787
EXPOSE 8787
USER node
ENTRYPOINT ["node","docker/start.mjs"]

FROM base AS workerd
COPY --from=worker-build /app/.cloudflare/output ./.cloudflare/output
COPY --from=worker-build /app/workerd ./node_modules/.bin/workerd
COPY scripts/workerd ./scripts/workerd
COPY src/storage/migrations.ts ./src/storage/
COPY src/runtime/proxy.ts ./src/runtime/
CMD ["workerd"]

FROM base AS standalone
COPY --from=build /app/web/dist ./web/dist
COPY --from=build /app/node_modules/hono ./node_modules/hono
COPY --from=build /app/node_modules/saxes ./node_modules/saxes
COPY --from=build /app/node_modules/xmlchars ./node_modules/xmlchars
COPY src ./src
CMD ["standalone"]
