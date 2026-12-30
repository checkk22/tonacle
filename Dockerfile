# syntax=docker/dockerfile:1.7
# Multi-stage product image. Digests pinned (multi-arch indexes). No registry push from CI.

ARG NODE_BOOKWORM_DIGEST=sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63
ARG NODE_BOOKWORM_SLIM_DIGEST=sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# -----------------------------------------------------------------------------
# Build: compile TypeScript + native SQLCipher addon; prune to production deps.
# -----------------------------------------------------------------------------
FROM node:22-bookworm@${NODE_BOOKWORM_DIGEST} AS build

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts/assert-no-harness-in-dist.mjs ./scripts/assert-no-harness-in-dist.mjs
RUN npm run build \
  && npm prune --omit=dev \
  && npm cache clean --force \
  && rm -rf /app/scripts

# -----------------------------------------------------------------------------
# Runtime: non-root 10001 from first process; util-linux (flock); no compiler.
# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim@${NODE_BOOKWORM_SLIM_DIGEST}

ENV NODE_ENV=production \
    TONACLE_UID=10001 \
    TONACLE_GID=10001 \
    TONACLE_DATA_DIR=/data \
    TONACLE_IN_CONTAINER=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends util-linux libstdc++6 \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --gid 10001 tonacle \
  && useradd --uid 10001 --gid 10001 --home-dir /data --shell /usr/sbin/nologin --no-create-home tonacle \
  && mkdir -p /data \
  && chown 10001:10001 /data \
  && chmod 0700 /data \
  && command -v flock

WORKDIR /app

COPY --from=build --chown=10001:10001 /app/package.json /app/package-lock.json ./
COPY --from=build --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/dist ./dist
COPY --chmod=0555 docker/entrypoint.sh /entrypoint.sh

# No secrets, no test/harness sources, no toolchain in this stage.
VOLUME ["/data"]
EXPOSE 8787

# Named volumes inherit ownership/mode of /data from this image (0700, 10001).
# Master key compose secret must be host-owned by UID 10001 mode 0400 (see README).
USER 10001
ENTRYPOINT ["/entrypoint.sh"]
# --http-bind 0.0.0.0 is allowed only with --container-bind-any inside a container
# (TONACLE_IN_CONTAINER=1 / /.dockerenv). Host publish stays 127.0.0.1:<port>.
CMD ["node", "dist/src/cli.js", "serve", \
     "--data-dir", "/data", \
     "--master-key-file", "/run/secrets/master_key", \
     "--http-bind", "0.0.0.0", \
     "--http-port", "8787", \
     "--public-port", "8787", \
     "--container-bind-any"]
