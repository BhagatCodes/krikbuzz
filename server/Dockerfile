# Krikbuzz API + realtime server.
# Build context is the REPO ROOT (npm workspaces live there):
#   docker build -f server/Dockerfile .
#
# Two stages: compile TypeScript with dev deps present, then ship only the
# runtime deps + dist. bcrypt is a native module - its prebuild is downloaded
# normally, but build-essential is installed and purged within the SAME layer
# so the toolchain never lands in the final image.

FROM node:20-bookworm-slim AS build
WORKDIR /app

# Workspace manifests first: this layer is cached until deps actually change.
COPY package.json package-lock.json ./
COPY server/package.json ./server/package.json
COPY client/package.json ./client/package.json
RUN npm ci

COPY server/tsconfig.json ./server/tsconfig.json
COPY server/src ./server/src
RUN npm run build -w @krikbuzz/server


FROM node:20-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY server/package.json ./server/package.json
COPY client/package.json ./client/package.json

# One layer: install toolchain -> install prod deps -> purge toolchain.
# A purge in a separate RUN would leave the bytes in the earlier layer.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && npm ci --omit=dev \
 && apt-get purge -y python3 make g++ \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*

COPY --from=build /app/server/dist ./server/dist

USER node
EXPOSE 4000
# server.listen(PORT) with no host binds the unspecified address (0.0.0.0 / ::),
# so the port is reachable from outside the container.
CMD ["node", "server/dist/src/index.js"]
