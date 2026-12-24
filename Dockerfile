# syntax=docker/dockerfile:1.7
# Multi-stage production build for the zkpay v2 backend: one image runs api, monitor, worker (`sweeper relay`) and migrate.
# Build standalone from `app/`:
#   docker build -t zkpay-app:local .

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

RUN pnpm prune --prod --ignore-scripts \
 && mkdir -p /stage/srv/app \
 && cp /workspace/app/package.json /workspace/app/pnpm-workspace.yaml /stage/srv/app/ \
 && cp -a /workspace/app/dist /stage/srv/app/dist \
 && cp -a /workspace/app/node_modules /stage/srv/app/node_modules \
 && for dir in /workspace/app/apps/* /workspace/app/libs/*; do \
      rel="${dir#/workspace/app/}"; \
      mkdir -p "/stage/srv/app/${rel}"; \
      cp "${dir}/package.json" "/stage/srv/app/${rel}/"; \
      cp -a "${dir}/dist" "/stage/srv/app/${rel}/dist"; \
      if [ -d "${dir}/node_modules" ]; then \
        cp -a "${dir}/node_modules" "/stage/srv/app/${rel}/node_modules"; \
      fi; \
    done \
 && find /stage/srv/app/node_modules -type f \( \
      -name '*.ts' -o -name '*.cts' -o -name '*.mts' -o -name '*.tsx' \
      -o -name '*.map' -o -name '*.md' -o -name '*.markdown' \
      -o -name '*.tsbuildinfo' \
    \) -delete \
 && find /stage/srv/app/dist /stage/srv/app/apps /stage/srv/app/libs -type f \( \
      -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' -o -name '*.tsbuildinfo' \
    \) -delete \
 && rm -rf /stage/srv/app/node_modules/.pnpm/typescript@* /stage/srv/app/node_modules/.pnpm/@typescript+typescript6@* \
 && cp /workspace/app/apps/api/openapi.json /stage/srv/app/apps/api/ \
 && mkdir -p /stage-monitor/srv/app/apps /stage-monitor/srv/app/libs \
 && cp /stage/srv/app/package.json /stage/srv/app/pnpm-workspace.yaml /stage-monitor/srv/app/ \
 && cp -a /stage/srv/app/dist /stage-monitor/srv/app/dist \
 && cp -a /stage/srv/app/node_modules /stage-monitor/srv/app/node_modules \
 && cp -a /stage/srv/app/apps/monitor /stage-monitor/srv/app/apps/monitor \
 && for lib in chain db domain http process-host; do \
      cp -a "/stage/srv/app/libs/${lib}" "/stage-monitor/srv/app/libs/${lib}"; \
    done \
 && rm -rf \
      /stage-monitor/srv/app/node_modules/@app/signing \
      /stage-monitor/srv/app/node_modules/@app/api \
      /stage-monitor/srv/app/node_modules/@app/sweeper \
      /stage-monitor/srv/app/node_modules/@app/relay \
      /stage-monitor/srv/app/node_modules/@google-cloud \
      /stage-monitor/srv/app/node_modules/.pnpm/@google-cloud+kms@*

# Self-hosted Apache-2.0 monitor image (`MON-11`: zero signing/KMS/API/sweeper/relay code or secrets)
FROM gcr.io/distroless/nodejs26-debian13:nonroot AS monitor-selfhost
ARG APP_IMAGE_TAG=selfhost-local
WORKDIR /srv/app
ENV NODE_ENV=production
ENV IMAGE_DIGEST=${APP_IMAGE_TAG}
COPY --from=build --chown=65532:65532 /stage-monitor/srv/app /srv/app
USER nonroot
ENTRYPOINT ["/nodejs/bin/node", "dist/main.js", "monitor"]

# Minimal non-root distroless runtime image (no shell, no apt, no npm, no devDependencies)
FROM gcr.io/distroless/nodejs26-debian13:nonroot AS runtime
ARG APP_IMAGE_TAG=dev-local
WORKDIR /srv/app
ENV NODE_ENV=production
ENV IMAGE_DIGEST=${APP_IMAGE_TAG}
COPY --from=build --chown=65532:65532 /stage/srv/app /srv/app
USER nonroot
ENTRYPOINT ["/nodejs/bin/node", "dist/main.js"]
