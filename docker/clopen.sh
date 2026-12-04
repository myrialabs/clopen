#!/bin/sh
# `clopen` in the official image — its entrypoint, and the command for
# `docker exec <container> clopen recover` (or status, logs…).
#
# 1. As root: hand the volume to the user Clopen runs as (uid 1000), then
#    run again as that user. Files root writes into /data would leave a
#    database Clopen can only read.
# 2. As that user: make sure the volume holds the newest Clopen — the one in
#    this image, or a newer one an update from the UI installed there — and
#    run it.
#
# Started with --user (Kubernetes runAsUser, OpenShift, Podman rootless), step
# 1 is skipped: the volume must then be writable by that user (fsGroup).

set -eu

APP_UID=1000
APP_GID=1000
SEED=/opt/clopen/app
APP=/data/app
ENTRY=node_modules/@myrialabs/clopen/bin/clopen.ts
FATAL=78

say() { printf 'clopen: %s\n' "$*" >&2; }

# A shell for looking around: docker run -it ghcr.io/myrialabs/clopen sh
case "${1:-}" in
	sh | bash | /*) exec "$@" ;;
esac

# Clopen listens on 9141 unless CLOPEN_PORT says otherwise. A PORT the
# platform sets (Railway, Render, Koyeb…) is opened too and passed through
# (backend/deploy/platform-port.ts).
# Kubernetes sets CLOPEN_PORT=tcp://<ip>:<port> in every pod once a Service
# is named clopen (as `docker run --link` does for a container called
# clopen): an address of that Service, not this setting.
case "${CLOPEN_PORT:-}" in *://*) unset CLOPEN_PORT ;; esac
export CLOPEN_PORT="${CLOPEN_PORT:-9141}"

# The compose file before this image kept the data at /root/.clopen, as root.
# That keeps working as it was; moving to /data is in docs/deploy.md.
if [ -f /root/.clopen/app.db ] && [ ! -f /data/clopen/app.db ]; then
	export HOME=/root CLOPEN_DATA_DIR=/root/.clopen
	if [ "$#" = 0 ]; then
		say "Your data is at /root/.clopen (an older setup), so Clopen runs as root."
		say "To move to the new layout, see: https://github.com/myrialabs/clopen/blob/main/docs/deploy.md#older-setups"
	fi
	LEGACY=1
fi

if [ "$(id -u)" = 0 ] && [ -z "${LEGACY:-}" ]; then
	# The same volume, mounted at /data by this compose file after the old
	# one mounted it at /root/.clopen: its contents arrive at the top of
	# /data. Moved into place — within one volume, so at once.
	if [ -f /data/app.db ] && [ ! -e /data/clopen/app.db ]; then
		say "Moving your data to /data/clopen (from an older setup)…"
		mkdir -p /data/clopen
		for entry in /data/* /data/.[!.]*; do
			[ -e "$entry" ] || continue
			case "${entry#/data/}" in app | bun | clopen) continue ;; esac
			mv "$entry" /data/clopen/
		done
		touch /data/clopen/.moved-from-root
	fi
	# Paths the old setup stored stay valid: its data folder, and projects it
	# kept at /root/projects. /root is new in every container, so on each start.
	if [ -f /data/clopen/.moved-from-root ] || [ -d /root/projects ]; then
		chmod 711 /root
		[ -f /data/clopen/.moved-from-root ] && [ ! -e /root/.clopen ] && ln -s /data/clopen /root/.clopen
		if [ -d /root/projects ] && [ "$(stat -c %u /root/projects)" != "$APP_UID" ]; then
			chown -R "$APP_UID:$APP_GID" /root/projects
		fi
	fi
	owned=1
	for path in /data /data/clopen /data/home /data/clopen/app.db; do
		if [ -e "$path" ] && [ "$(stat -c %u "$path")" != "$APP_UID" ]; then owned=0; fi
	done
	if [ "$owned" = 0 ]; then
		say "Giving /data to the clopen user (uid $APP_UID) — once, can take a minute on a large volume…"
		if ! chown -R "$APP_UID:$APP_GID" /data; then
			say "Couldn't change the owner of /data. Make the volume writable by uid $APP_UID, then start again."
			exit "$FATAL"
		fi
	fi
	exec setpriv --reuid="$APP_UID" --regid="$APP_GID" --init-groups "$0" "$@"
fi

# Created here, as the user, so nothing in the volume starts out owned by root.
if ! { mkdir -p "$CLOPEN_DATA_DIR" "$HOME" "$BUN_INSTALL" 2>/dev/null && [ -w "$CLOPEN_DATA_DIR" ]; }; then
	say "$CLOPEN_DATA_DIR isn't writable by uid $(id -u). Give that user the volume (Kubernetes: securityContext.fsGroup), then start again."
	exit "$FATAL"
fi

# The newest of the image's Clopen and the volume's. A newer image replaces
# the volume's copy; a newer copy (updated from the UI) is kept.
version_of() {
	sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$1/node_modules/@myrialabs/clopen/package.json" 2>/dev/null | head -n 1
}
image_version=$(version_of "$SEED")
have_version=$(version_of "$APP")
if [ -z "$have_version" ] || HAVE="$have_version" IMAGE="$image_version" \
	bun -e 'process.exit(Bun.semver.order(process.env.HAVE, process.env.IMAGE) < 0 ? 0 : 1)'; then
	[ -n "$have_version" ] && [ "$#" = 0 ] && say "Moving Clopen v$have_version to v$image_version (from this image)…"
	staging="$APP.new.$$"
	rm -rf "$staging"
	cp -a "$SEED" "$staging"
	rm -rf "$APP"
	mv "$staging" "$APP"
fi

exec bun "$APP/$ENTRY" "$@"
