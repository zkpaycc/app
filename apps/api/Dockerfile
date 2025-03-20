# Stage 1: Build Stage
FROM node:22-alpine AS development

WORKDIR /app

COPY . .

RUN npm ci --force

# Build the application
RUN NX_DAEMON=false npx nx build core --prod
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