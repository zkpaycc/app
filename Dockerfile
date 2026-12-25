# syntax=docker/dockerfile:1.7

FROM node:26.15.1-bookworm-slim AS build
WORKDIR /workspace/app

RUN npm install -g pnpm@12.30.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
COPY apps/api/package.json ./apps/api/
COPY apps/monitor/package.json ./apps/monitor/
COPY apps/relay/package.json ./apps/relay/
COPY apps/sweeper/package.json ./apps/sweeper/
COPY libs/chain/package.json ./libs/chain/
COPY libs/db/package.json ./libs/db/
COPY libs/domain/package.json ./libs/domain/
COPY libs/http/package.json ./libs/http/
COPY libs/process-host/package.json ./libs/process-host/
COPY libs/signing/package.json ./libs/signing/
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY src ./src
COPY apps ./apps
COPY libs ./libs
RUN pnpm build

FROM build AS production
# @mysten/sui brings the compiler along, for the types of its GraphQL queries.
RUN pnpm prune --prod --ignore-scripts \
 && rm -rf src apps/*/src libs/*/src node_modules/.pnpm/typescript@* node_modules/.pnpm/@typescript+* \
 && find . -type f \( -name '*.ts' -o -name '*.cts' -o -name '*.mts' -o -name '*.map' -o -name '*.md' -o -name '*.tsbuildinfo' \) -delete

FROM production AS monitor-only
RUN rm -rf apps/api apps/relay apps/sweeper libs/signing \
      node_modules/@app/api node_modules/@app/relay node_modules/@app/sweeper node_modules/@app/signing \
      node_modules/.pnpm/@google-cloud+kms@*

FROM gcr.io/distroless/nodejs26-debian13:nonroot AS monitor-selfhost
ARG APP_IMAGE_TAG=selfhost-local
WORKDIR /srv/app
ENV NODE_ENV=production
ENV IMAGE_TAG=${APP_IMAGE_TAG}
COPY --from=monitor-only /workspace/app ./
USER nonroot
ENTRYPOINT ["/nodejs/bin/node", "dist/main.js", "monitor"]

FROM gcr.io/distroless/nodejs26-debian13:nonroot AS runtime
ARG APP_IMAGE_TAG=dev-local
WORKDIR /srv/app
ENV NODE_ENV=production
ENV IMAGE_TAG=${APP_IMAGE_TAG}
COPY --from=production /workspace/app ./
USER nonroot
ENTRYPOINT ["/nodejs/bin/node", "dist/main.js"]
