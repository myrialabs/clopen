# The official Clopen image — ghcr.io/myrialabs/clopen
#
# Everything Clopen keeps lives in one volume at /data: its data, the home
# folder (engine sign-ins, git and ssh config), projects, and the installed
# Clopen itself — so an update from the UI survives a restart, and a newer
# image moves the volume forward (docker/clopen.sh).
#
#   docker run -d -p 9141:9141 -v clopen:/data ghcr.io/myrialabs/clopen
#
# Guide: docs/deploy.md

ARG BUN_VERSION=1.3.14
ARG NODE_VERSION=22

# ── Build: the npm package, from this checkout ────────────────────────────────
# Node, for Vite only; the image itself has none.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS node

# The web files are the same on every CPU, so this stage runs on the builder's
# own platform — no emulation for the slow part of a multi-arch build.
FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS build
# Vite runs on Node here, as it does in CI. Without a real `node`, the Bun image
# runs it on Bun, where the build script's heap limit (NODE_OPTIONS) means
# nothing, and the build could use up the runner's memory.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /src
COPY package.json bun.lock ./
# One dependency downloads from GitHub, not npm, and an outage there can last
# minutes: keep trying for about four.
RUN for wait in 15 30 60 120 stop; do \
		bun install --frozen-lockfile --ignore-scripts && break; \
		[ "$wait" = stop ] && exit 1; sleep "$wait"; \
	done
COPY . .
RUN bun run build \
	&& bun scripts/stamp-launcher-fingerprint.ts \
	&& mkdir -p /out \
	&& bun pm pack --destination /out \
	&& mv /out/*.tgz /out/clopen.tgz

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM oven/bun:${BUN_VERSION}

# git/ssh for projects, procps for the process and port tools, tini to reap
# what agents leave behind, and the libraries Chrome needs for the browser
# preview (Chrome itself installs from Settings → Stack, for any CPU).
RUN apt-get update && apt-get install -y --no-install-recommends \
		ca-certificates curl git openssh-client procps tini unzip \
		libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 \
		libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
		libpango-1.0-0 libcairo2 libasound2t64 libdbus-1-3 fonts-liberation \
	&& rm -rf /var/lib/apt/lists/*

# The install the volume starts from. It is copied, not downloaded, so the
# first start works offline and takes seconds.
COPY --from=build /out/clopen.tgz /tmp/clopen.tgz
# Its dependencies still come from npm and GitHub; retried like the install above.
RUN for wait in 15 30 60 120 stop; do \
		BUN_INSTALL_GLOBAL_DIR=/opt/clopen/app BUN_INSTALL_BIN=/opt/clopen/bin \
			bun add -g /tmp/clopen.tgz && break; \
		[ "$wait" = stop ] && exit 1; sleep "$wait"; \
	done \
	&& rm -f /tmp/clopen.tgz \
	&& rm -rf /root/.bun/install/cache

# The entrypoint, and `clopen` for docker exec — one script (docker/clopen.sh).
COPY docker/clopen.sh /usr/local/bin/clopen
RUN chmod 755 /usr/local/bin/clopen \
	&& mkdir -p /data/home && chown -R 1000:1000 /data

# The `bun` user (uid 1000) runs Clopen; the entrypoint starts as root only
# to hand it the volume, then drops to it. /usr/local/bin comes first so
# `clopen` is always that script, never the link an update puts in /data/bun/bin.
ENV HOME=/data/home \
	CLOPEN_DATA_DIR=/data/clopen \
	BUN_INSTALL=/data/bun \
	PATH=/usr/local/bin:/data/bun/bin:$PATH \
	CLOPEN_CONTAINER=1 \
	CLOPEN_HOST=0.0.0.0 \
	NODE_ENV=production \
	IS_SANDBOX=1

VOLUME /data
WORKDIR /data/home
EXPOSE 9141

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
	CMD port="${CLOPEN_PORT:-9141}"; case "$port" in *://*) port=9141 ;; esac; \
		curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/clopen"]
