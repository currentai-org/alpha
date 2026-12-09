# Alpha's web app (web/: the site and the chat) as a plain Node server. The public
# repository's .github/workflows/image.yml publishes its chat build to GHCR on a release tag or a
# manual run; here .github/workflows/web-image.yml builds it and smokes it with a real chat turn.
#
# Build context is the repository root, so the pnpm workspace, its one lockfile and web/'s patches
# are in view: `docker build -f web/Dockerfile .` from the root. web/Dockerfile.dockerignore keeps
# the rest of the repository out of the context.
#
# ADAPTER=node swaps the Vercel adapter for @sveltejs/adapter-node, already a dependency of web/.
# APP_SURFACE (src/lib/surface.ts) empty builds the site with chat under /chat; the published image and
# selfhost/compose.yaml build with APP_SURFACE=chat, the chat at the root of its host.
# GIT_SHA and GIT_REF name the commit inside the image; runtimeEnv.js reads them where Vercel would
# set VERCEL_GIT_COMMIT_*.

# Each base image is pinned by digest on its FROM line, so the build stages get the same operating system
# on every rebuild. A new digest is taken by hand: .github/dependabot.yml opens security updates only, and
# an image carries no advisory. Dependabot reads only a literal FROM line, so no ARG.
#
# The build stages use Node's Debian 13 slim image through Google's mirror of Docker Hub's library
# images, so no anonymous pull limit fails a build. The version matches web/.nvmrc's major.
# The image that serves is the same Node slim image with Debian's security updates applied at build
# time (apt-get upgrade), so a fix Debian has shipped reaches the next build without waiting on a new
# base digest. That step makes the serving stage's packages depend on the build date, which is the point:
# the image scan in image.yml fails on a high or critical finding with a fix available.

# The checkout's root, when a build passes it as the named context `gitmeta` (selfhost/compose.yaml
# does), so an image built from a checkout names its branch and commit with no build argument. Empty
# otherwise. The build stage copies only .git's HEAD, packed-refs and refs/heads from it, and BuildKit
# sends only the paths a COPY names, so neither the objects nor the rest of the tree is transferred.
FROM scratch AS gitmeta

FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS build
WORKDIR /app
# The version in package.json's packageManager field.
RUN npm install -g pnpm@11.0.8
COPY . .
RUN pnpm install --frozen-lockfile --filter aipotluck-web...
WORKDIR /app/web
ARG GIT_SHA=""
ARG GIT_REF=""
ARG APP_SURFACE=""
ENV ADAPTER=node CI=true GIT_SHA=${GIT_SHA} GIT_REF=${GIT_REF} APP_SURFACE=${APP_SURFACE} NODE_OPTIONS=--max-old-space-size=6144
RUN pnpm exec vite build
# The operator CLIs (`node build/cli/import-open-webui.mjs`) as plain Node scripts, so the image runs
# them with no dev dependency: vite.operator-cli.config.ts.
RUN pnpm build:operator-cli
# Last in this stage, so a new commit rebuilds only these two layers: build/git.json for serve.mjs,
# from the gitmeta files when there are any (scripts/write-git-info.mjs).
# The bracketed names are wildcards so a checkout with no .git directory (a tarball, or a worktree, whose
# .git is a file) copies nothing instead of failing the build.
COPY --from=gitmeta .gi[t]/HEAD* .gi[t]/packed-refs* /gitmeta/
COPY --from=gitmeta .gi[t]/refs/head[s] /gitmeta/refs/heads/
RUN node scripts/write-git-info.mjs /gitmeta

# Production dependencies only, from the same lockfile: the runtime stage below copies this tree, not
# the build's, so no dev dependency ships. drizzle-kit and vite's tooling bring esbuild's Go binaries,
# which carried every Go finding the image scan reported.
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS prod-deps
WORKDIR /app
RUN npm install -g pnpm@11.0.8
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter aipotluck-web...
# The one directory the process writes, made here because the image that serves has no shell to run
# mkdir: CUSTODIAL_STORAGE_BACKEND=local's files, where selfhost/compose.yaml mounts a volume.
RUN mkdir -p /data/files

# The image that serves, and the last stage, so a build with no --target builds it.
FROM node:24-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4
# Debian's security updates, then no package lists left behind. /nodejs/bin/node is where operators,
# the chart, the compose health checks and the AWS host call node, so it stays a path that works.
RUN apt-get update \
	&& apt-get upgrade -y --no-install-recommends \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /nodejs/bin \
	&& ln -s /usr/local/bin/node /nodejs/bin/node
ARG GIT_SHA=""
ARG GIT_REF=""
ARG APP_SURFACE=""
LABEL org.opencontainers.image.source="https://github.com/currentai-org/alpha" \
	org.opencontainers.image.revision="${GIT_SHA}" \
	org.opencontainers.image.licenses="MIT"
# The built server imports its production dependencies from node_modules at runtime, and
# db-migrate.mjs needs drizzle-orm, postgres and the drizzle/ folder: the workspace with production
# dependencies only, plus the server the build stage built. Owned by root and read-only to the process.
COPY --from=prod-deps /app /app
COPY --from=build /app/web/build /app/web/build
# A new volume mounted here takes this directory's owner. uid 1000 is the `node` user of the images
# before this one, so a volume they created stays writable.
COPY --from=prod-deps --chown=1000:1000 /data/files /data/files
WORKDIR /app/web
# node is on PATH, so `docker exec <container> node …` and the operator CLIs (`node build/cli/<name>.mjs`) work.
# UV_THREADPOOL_SIZE: Node resolves host names on libuv's pool, 4 threads by default. On a machine with no
# internet whose DNS times out rather than refusing, the search engines' lookups of public hosts each hold a
# thread for seconds, and the local archive's lookup (kiwix) waits behind them past the search deadline.
# BODY_SIZE_LIMIT: adapter-node refuses a request body over 512 kB unless told otherwise, and the app takes
# attachments up to PLATFORM_BODY_BYTES (web/src/lib/chat/constants/uploadLimits.ts), so the limit is that number.
ENV PATH=/nodejs/bin:/usr/local/bin:/usr/bin:/bin \
	NODE_ENV=production PORT=3000 HOST=0.0.0.0 GIT_SHA=${GIT_SHA} GIT_REF=${GIT_REF} APP_SURFACE=${APP_SURFACE} \
	UV_THREADPOOL_SIZE=16 \
	BODY_SIZE_LIMIT=4500000
USER 1000:1000
EXPOSE 3000
# One check for web and the worker (scripts/healthcheck.mjs): the worker by the age of its heartbeat file, web by
# /chat/healthcheck (/healthcheck on a chat-surface build), which answers 200 only when the model registry can
# serve a turn. The compose files and the AWS host set none of their own.
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 \
	CMD ["/nodejs/bin/node", "scripts/healthcheck.mjs"]
# Migrations on every start, as Vercel's build runs them on every deploy (the migrator is idempotent and
# records what it applied), then the server, in the one Node process the base image's entrypoint
# starts, so SIGTERM reaches the server's graceful shutdown.
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["scripts/serve.mjs"]
