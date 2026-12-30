#!/bin/sh
# Start an image the way people will, and check what they will rely on.
# CI runs it on every image before anything is published; it runs as well
# on any machine with Docker:
#
#   docker/smoke-test.sh ghcr.io/myrialabs/clopen:latest

set -eu

IMAGE="${1:?usage: docker/smoke-test.sh <image>}"
NAME="clopen-smoke-$$"
VOLUME="clopen-smoke-$$"
PORT="${SMOKE_PORT:-19141}"
PORT_VIA_PLATFORM="${SMOKE_PORT_VIA_PLATFORM:-18080}"
PORT_VIA_9141="${SMOKE_PORT_VIA_9141:-19142}"

step() { printf '\n── %s\n' "$*"; }
fail() {
	printf '✗ %s\n' "$*" >&2
	docker logs "$NAME" 2>&1 | tail -40 >&2 || true
	exit 1
}
cleanup() {
	docker rm -f "$NAME" >/dev/null 2>&1 || true
	docker rm -f -v "$NAME-platform" >/dev/null 2>&1 || true
	docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

healthy_within() {
	i=0
	while [ "$i" -lt "$1" ]; do
		if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then return 0; fi
		i=$((i + 1))
		sleep 1
	done
	return 1
}

step "First start on an empty volume"
docker run -d --name "$NAME" -p "$PORT:9141" -v "$VOLUME:/data" "$IMAGE" >/dev/null
healthy_within 120 || fail "not answering /api/health after 120s"
docker logs "$NAME" 2>&1 | grep -q 'Setup code:' || fail "no setup code in the output"
if docker logs "$NAME" 2>&1 | grep -q 'Giving /data'; then fail "an empty volume needed its owner changed"; fi

step "Runs as uid 1000, owns everything it wrote"
user=$(docker exec "$NAME" sh -c 'ps -o user= -p "$(pgrep -f "bin/clopen.ts" | head -n 1)"')
[ "$user" = "bun" ] || fail "runs as '$user', not bun"
# Clopen is still installing packages in the background, and a file that vanishes
# while find is looking reads as an error or a wrong owner. One clean pass is
# enough: a file that really has the wrong owner is there every time.
i=0
until foreign=$(docker exec "$NAME" find /data -xdev ! -user bun -print -quit 2>&1) && [ -z "$foreign" ]; do
	i=$((i + 1))
	[ "$i" -lt 60 ] || fail "not owned by the clopen user, or not readable: $foreign"
	sleep 1
done

step "docker exec … clopen works"
docker exec "$NAME" clopen status >/dev/null || fail "clopen status failed"
docker exec "$NAME" clopen recover 2>&1 | grep -q 'set up' || fail "clopen recover said something unexpected"

step "Restart keeps it working"
docker restart "$NAME" >/dev/null
healthy_within 60 || fail "not answering after a restart"
if docker logs "$NAME" 2>&1 | grep -q 'Moving Clopen'; then fail "a restart replaced the installed Clopen"; fi

step "A platform's PORT opens Clopen too, beside 9141"
PLATFORM="$NAME-platform"
docker run -d --name "$PLATFORM" -e PORT=8080 -p "$PORT_VIA_PLATFORM:8080" -p "$PORT_VIA_9141:9141" "$IMAGE" >/dev/null
answers() { curl -fsS "http://127.0.0.1:$1/api/health" >/dev/null 2>&1; }
i=0
until answers "$PORT_VIA_PLATFORM"; do
	i=$((i + 1))
	[ "$i" -lt 120 ] || { docker logs "$PLATFORM" 2>&1 | tail -40 >&2; fail "not answering on the platform's port after 120s"; }
	sleep 1
done
answers "$PORT_VIA_9141" || fail "not answering on 9141 beside the platform's port"
docker exec "$PLATFORM" curl -fsS http://127.0.0.1:9141/api/health >/dev/null || fail "the health check's port doesn't answer"
docker rm -f -v "$PLATFORM" >/dev/null

step "Stops promptly and cleanly"
start=$(date +%s)
docker stop -t 30 "$NAME" >/dev/null
took=$(( $(date +%s) - start ))
code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
[ "$took" -lt 20 ] || fail "took ${took}s to stop"
[ "$code" = 0 ] || fail "stopped with exit code $code"

printf '\n✓ %s passed\n' "$IMAGE"
