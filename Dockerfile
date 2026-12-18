# Halo Catalog as a server: the web interface on port 8780, sharing on port 16881.
#
#   docker build -t halo-catalog .
#   docker run -d --name halo-catalog \
#     -e HALO_CATALOG_PASSWORD='choose-a-long-password' \
#     -e HALO_MODELS_INDEXERS='https://<an indexer>' \
#     -p 8780:8780 -p 16881:16881/tcp -p 16881:16881/udp \
#     -e PUID=$(id -u) -e PGID=$(id -g) \
#     -v halo-data:/data -v /path/to/models:/models \
#     halo-catalog
#
# Builds for linux/amd64 and linux/arm64. See README.md, "Run it on a server".

FROM node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31 AS build
WORKDIR /src
# The interface is built from desktop/ and bundles the shared code in src/.
COPY desktop/package.json desktop/package-lock.json desktop/
# A small local stand-in for a WebRTC module the server never uses; the lock file points at it.
COPY desktop/vendor desktop/vendor
RUN cd desktop && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund
COPY src src
COPY desktop/src desktop/src
COPY desktop/scripts/build-server.cjs desktop/scripts/known-defaults.cjs desktop/scripts/
# The known publishers and indexers every build carries (see CONTRIBUTING.md).
COPY known known
# Optional release defaults baked into the image on top of known/ (never committed); the same variables at run time win.
ARG HALO_MODELS_DEFAULT_INDEXERS=""
ARG HALO_MODELS_DEFAULT_REGISTRY=""
ARG HALO_MODELS_DEFAULT_RPC=""
ARG HALO_MODELS_DEFAULT_TRUSTED=""
RUN cd desktop && npm run build:server

# Only what runs: the server's own dependencies (no Electron, no build tools).
FROM node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31 AS deps
WORKDIR /app
COPY desktop/package.json desktop/package-lock.json ./
COPY desktop/vendor vendor
# npm links the stand-in by a path that only exists on the machine the lock file was written on:
# put the real folder there instead.
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force \
 && rm -rf node_modules/webrtc-polyfill && cp -r vendor/webrtc-polyfill-stub node_modules/webrtc-polyfill

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
ENV NODE_ENV=production \
    HOME=/data \
    HALO_CATALOG_DATA=/data \
    HALO_CATALOG_MODELS=/models \
    HALO_CATALOG_PORT=8780 \
    HALO_CATALOG_SHARE_PORT=16881 \
    HF_HOME=/models/.cache/huggingface \
    OLLAMA_MODELS=/models/ollama
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/package.json package.json
COPY --from=build /src/desktop/dist-server dist-server
COPY docker/entrypoint.sh /usr/local/bin/halo-entrypoint
RUN mkdir -p /data /models && chown node:node /data /models
# The entrypoint drops root at once: the server runs as PUID:PGID (default 1000:1000), so the
# files it writes in a mounted models folder belong to you. `--user` works too.
VOLUME ["/data", "/models"]
EXPOSE 8780 16881/tcp 16881/udp
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HALO_CATALOG_PORT||8780)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["halo-entrypoint"]
CMD ["node", "dist-server/server/index.mjs"]
