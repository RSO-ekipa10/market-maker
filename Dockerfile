# Four stages: a shared base, then production dependencies and the compiled code produced separately, and the final
# image only receives both results. Every stage uses the same Node.js base, pinned by tag and digest; its major
# version follows "engines" in package.json.

FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base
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
# The service runs on node alone: npm, npx, corepack and yarn stay out of the image that runs.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=compile /app/dist ./dist
# The commit this image is built from; the service calls an empty one "unknown". Down here, since every layer below an
# ARG is built again when its value changes.
ARG VERSION=""
ENV SERVICE_VERSION=$VERSION
# Unprivileged user of the base image; the chart also demands non-root and a read-only root file system.
USER node
# The health probes (8080) and GET /metrics (9464, METRICS_PORT) are the only listeners.
EXPOSE 8080 9464
CMD ["node", "dist/main.js"]
