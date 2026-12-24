# Four stages: a shared base, then production dependencies and the compiled code produced separately, and the final
# image only receives both results. Every stage uses the same Node.js base, pinned by tag and digest; its major
# version follows "engines" in package.json.

FROM node:24.22.2-trixie-slim@sha256:0820eaa85e07d0490446dd01d14707e17e6108a36988cf374899cd057eb3812d AS base
WORKDIR /app
COPY package.json package-lock.json ./

# Runtime dependencies only.
FROM base AS prod-deps
RUN npm ci --omit=dev --ignore-scripts

# Everything needed to compile; nothing from here reaches the final image except dist/.
FROM base AS compile
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=compile /app/dist ./dist
# Unprivileged user of the base image; the chart also demands non-root and a read-only root file system.
USER node
# The health probes (8080) and GET /metrics (9464, METRICS_PORT) are the only listeners.
EXPOSE 8080 9464
CMD ["node", "dist/main.js"]
