# syntax=docker/dockerfile:1.7
FROM node:26-bookworm-slim AS build
WORKDIR /srv/app
RUN npm install -g pnpm@12.30.1
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:26-bookworm-slim AS runtime
WORKDIR /srv/app
ENV NODE_ENV=production
COPY --from=build /srv/app/package.json ./package.json
COPY --from=build /srv/app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=build /srv/app/node_modules ./node_modules
COPY --from=build /srv/app/dist ./dist
COPY --from=build /srv/app/apps ./apps
COPY --from=build /srv/app/libs ./libs
USER node
ENTRYPOINT ["node", "dist/main.js"]
