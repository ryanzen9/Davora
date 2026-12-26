FROM node:24-bookworm@sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f AS runtime
FROM oven/bun:1.3.13@sha256:87416c977a612a204eb54ab9f3927023c2a3c971f4f345a01da08ea6262ae30e AS bun
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock ./
COPY web/package.json web/bun.lock ./web/
RUN bun install --frozen-lockfile --ignore-scripts && cd web && bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN cd web && bun run build

FROM build AS worker-build
COPY --from=runtime /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN bun run build:worker && cp node_modules/@cloudflare/workerd-linux-*/bin/workerd /app/workerd

FROM runtime AS base
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY LICENSE package.json ./
COPY migrations ./migrations
COPY docker/*.mjs ./docker/
ENV DAVORA_HOST=0.0.0.0 DAVORA_PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD ["node", "docker/health.mjs"]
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
