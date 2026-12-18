# Sonbal hub image. Build from the repository root:  docker build -f docker/Dockerfile -t sonbal .
# Environment names (SONBAL_*) and the CLI name follow src/brand.ts.

FROM node:26-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
# The build id (src/version.ts BUILD): the image has no .git, so the builder passes the commit:
#   docker build --build-arg SONBAL_BUILD=$(git rev-parse --short=7 HEAD) ...
ARG SONBAL_BUILD=""
ENV SONBAL_BUILD=$SONBAL_BUILD
COPY tsconfig.json build.mjs ./
COPY scripts/connector-files.mjs ./scripts/
COPY src ./src
COPY extension ./extension
COPY connectors ./connectors
COPY map ./map
COPY skills ./skills
RUN npm run build

FROM node:26-slim
# Links a package pushed to GitHub's container registry to this repository (its access follows the repository's).
LABEL org.opencontainers.image.source="https://github.com/sonbal-dev/sonbal"
ENV NODE_ENV=production \
    SONBAL_HOME=/data \
    NODE_COMPILE_CACHE=/data/cache/v8
WORKDIR /app
# The bundles are self-contained: no node_modules is needed at run time.
COPY --from=build /src/dist ./dist
COPY package.json ./
# The bundled renderer plugins, to install with: docker exec <container> node /app/dist/cli.mjs plugin add /app/plugins/<id>
COPY plugins/cloudflare-browser-run ./plugins/cloudflare-browser-run
# Nothing runs npm, npx or corepack in the image: dropping them saves space and attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 7662
# Node slim images have no curl, so the check uses Node's fetch. 127.0.0.1 is always an accepted Host.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7662/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/daemon.mjs", "--server", "--home", "/data"]
