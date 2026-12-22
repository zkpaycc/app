# syntax=docker/dockerfile:1.7
# Multi-stage production build for zkpay v2 backend (api, monitor, sweeper, relay, migrate).
# Build from `app/` with the sibling `ts-sdk` context:
#   docker build --build-context ts_sdk=../ts-sdk -t zkpay-app:local .

FROM node:26.15.1-bookworm-slim AS build
WORKDIR /workspace

RUN npm install -g pnpm@12.30.1

# 1. Build linked workspace @zkpay/* packages from named `ts_sdk` context (cached layer)
COPY --from=ts_sdk package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./ts-sdk/
COPY --from=ts_sdk packages/core/package.json ./ts-sdk/packages/core/
COPY --from=ts_sdk packages/registry/package.json ./ts-sdk/packages/registry/
COPY --from=ts_sdk packages/family-evm/package.json ./ts-sdk/packages/family-evm/
COPY --from=ts_sdk packages/family-solana/package.json ./ts-sdk/packages/family-solana/
COPY --from=ts_sdk packages/family-sui/package.json ./ts-sdk/packages/family-sui/
COPY --from=ts_sdk packages/sdk/package.json ./ts-sdk/packages/sdk/
COPY --from=ts_sdk packages/recover/package.json ./ts-sdk/packages/recover/
COPY --from=ts_sdk packages/family-near/package.json ./ts-sdk/packages/family-near/
COPY --from=ts_sdk packages/family-ton/package.json ./ts-sdk/packages/family-ton/
COPY --from=ts_sdk packages/family-tron/package.json ./ts-sdk/packages/family-tron/
RUN pnpm --dir /workspace/ts-sdk install --frozen-lockfile --ignore-scripts

COPY --from=ts_sdk packages/core ./ts-sdk/packages/core
COPY --from=ts_sdk packages/registry ./ts-sdk/packages/registry
COPY --from=ts_sdk packages/family-evm ./ts-sdk/packages/family-evm
COPY --from=ts_sdk packages/family-solana ./ts-sdk/packages/family-solana
COPY --from=ts_sdk packages/family-sui ./ts-sdk/packages/family-sui
RUN pnpm --dir /workspace/ts-sdk \
      --filter @zkpay/core \
      --filter @zkpay/registry \
      --filter @zkpay/family-evm \
      --filter @zkpay/family-solana \
      --filter @zkpay/family-sui \
      build

# 2. Install & build `app` workspace (lockfile-first for optimal Docker layer caching)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./app/
COPY apps/api/package.json ./app/apps/api/
COPY apps/monitor/package.json ./app/apps/monitor/
COPY apps/relay/package.json ./app/apps/relay/
COPY apps/sweeper/package.json ./app/apps/sweeper/
COPY libs/chain/package.json ./app/libs/chain/
COPY libs/db/package.json ./app/libs/db/
COPY libs/domain/package.json ./app/libs/domain/
COPY libs/http/package.json ./app/libs/http/
COPY libs/notify/package.json ./app/libs/notify/
COPY libs/signing/package.json ./app/libs/signing/
RUN pnpm --dir /workspace/app install --frozen-lockfile --ignore-scripts

COPY src ./app/src
COPY apps ./app/apps
COPY libs ./app/libs
RUN pnpm --dir /workspace/app build

# 3. Prune devDependencies & assemble minimal production stage under /stage/srv
RUN pnpm --dir /workspace/app prune --prod --ignore-scripts \
 && mkdir -p /stage/srv/app /stage/srv/ts-sdk/packages \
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
 && for pkg in core registry family-evm family-solana family-sui; do \
      mkdir -p "/stage/srv/ts-sdk/packages/${pkg}"; \
      cp "/workspace/ts-sdk/packages/${pkg}/package.json" "/stage/srv/ts-sdk/packages/${pkg}/"; \
      cp -a "/workspace/ts-sdk/packages/${pkg}/dist" "/stage/srv/ts-sdk/packages/${pkg}/dist"; \
      for extra in snapshot.json spec-ref.json public-rpcs.json; do \
        if [ -f "/workspace/ts-sdk/packages/${pkg}/${extra}" ]; then \
          cp "/workspace/ts-sdk/packages/${pkg}/${extra}" "/stage/srv/ts-sdk/packages/${pkg}/"; \
        fi; \
      done; \
    done \
 && ln -s /srv/app/node_modules /stage/srv/ts-sdk/node_modules \
 && find /stage/srv/app/node_modules -type f \( \
      -name '*.d.ts' -o -name '*.d.cts' -o -name '*.d.mts' \
      -o -name '*.map' -o -name '*.md' -o -name '*.markdown' \
      -o -name '*.tsbuildinfo' \
    \) -delete \
 && find /stage/srv/app/dist /stage/srv/app/apps /stage/srv/app/libs /stage/srv/ts-sdk/packages -type f \( \
      -name '*.d.ts' -o -name '*.d.ts.map' -o -name '*.js.map' -o -name '*.tsbuildinfo' \
    \) -delete \
 && rm -rf /stage/srv/app/node_modules/.pnpm/swagger-ui-dist@* \
 && mkdir -p /stage-monitor/srv/app/apps /stage-monitor/srv/app/libs \
 && cp /stage/srv/app/package.json /stage/srv/app/pnpm-workspace.yaml /stage-monitor/srv/app/ \
 && cp -a /stage/srv/app/dist /stage-monitor/srv/app/dist \
 && cp -a /stage/srv/app/node_modules /stage-monitor/srv/app/node_modules \
 && cp -a /stage/srv/app/apps/monitor /stage-monitor/srv/app/apps/monitor \
 && for lib in chain db domain http; do \
      cp -a "/stage/srv/app/libs/${lib}" "/stage-monitor/srv/app/libs/${lib}"; \
    done \
 && rm -rf \
      /stage-monitor/srv/app/node_modules/@app/signing \
      /stage-monitor/srv/app/node_modules/@app/api \
      /stage-monitor/srv/app/node_modules/@app/sweeper \
      /stage-monitor/srv/app/node_modules/@app/relay \
      /stage-monitor/srv/app/node_modules/@app/notify \
      /stage-monitor/srv/app/node_modules/@google-cloud \
      /stage-monitor/srv/app/node_modules/.pnpm/@google-cloud+kms@*

# 4a. Self-hosted Apache-2.0 monitor image (`MON-11`: zero signing/KMS/API/sweeper/relay code or secrets)
FROM gcr.io/distroless/nodejs26-debian13:nonroot AS monitor-selfhost
ARG APP_IMAGE_TAG=selfhost-local
WORKDIR /srv/app
ENV NODE_ENV=production
ENV IMAGE_DIGEST=${APP_IMAGE_TAG}
COPY --from=build --chown=65532:65532 /stage-monitor/srv/app /srv/app
COPY --from=build --chown=65532:65532 /stage/srv/ts-sdk /srv/ts-sdk
USER nonroot
ENTRYPOINT ["/nodejs/bin/node", "dist/main.js", "monitor"]

# 4b. Minimal non-root distroless runtime image (no shell, no apt, no npm, no devDependencies)
FROM gcr.io/distroless/nodejs26-debian13:nonroot AS runtime
ARG APP_IMAGE_TAG=dev-local
WORKDIR /srv/app
ENV NODE_ENV=production
ENV IMAGE_DIGEST=${APP_IMAGE_TAG}
COPY --from=build --chown=65532:65532 /stage/srv/app /srv/app
COPY --from=build --chown=65532:65532 /stage/srv/ts-sdk /srv/ts-sdk
USER nonroot
ENTRYPOINT ["/nodejs/bin/node", "dist/main.js"]
