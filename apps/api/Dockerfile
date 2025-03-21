# Stage 1: Build Stage
FROM node:22-alpine AS development

WORKDIR /app

COPY . .

# Merge dependencies
RUN node apps/api/merge-deps.js
RUN npm ci --force

RUN NX_DAEMON=false npx nx sync
# Build the core library
RUN NX_DAEMON=false npx nx build core --prod
# Build the API application
RUN NX_DAEMON=false npx nx build api --prod

# Stage 2: Production Stage
FROM node:22-alpine AS production

WORKDIR /app

# Copy compiled output and package.json
COPY --from=development /app/libs/core/dist ./libs/core/dist
COPY --from=development /app/libs/core/package.json ./libs/core/package.json
COPY --from=development /app/apps/api/dist ./apps/api/dist
COPY --from=development /app/package*.json ./

# Install production dependencies
RUN npm ci --production --force

# Set environment
ENV NODE_ENV=production
EXPOSE 3990

# Start the application
CMD ["node", "apps/api/dist/src/main.js"]