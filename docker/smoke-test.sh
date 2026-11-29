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

step() { printf '\n── %s\n' "$*"; }
fail() {
	printf '✗ %s\n' "$*" >&2
	docker logs "$NAME" 2>&1 | tail -40 >&2 || true
	exit 1
}
cleanup() {
	docker rm -f "$NAME" >/dev/null 2>&1 || true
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
foreign=$(docker exec "$NAME" find /data -xdev ! -user bun -print -quit)
[ -z "$foreign" ] || fail "not owned by the clopen user: $foreign"

step "docker exec … clopen works"
docker exec "$NAME" clopen status >/dev/null || fail "clopen status failed"
docker exec "$NAME" clopen recover 2>&1 | grep -q 'set up' || fail "clopen recover said something unexpected"

step "Restart keeps it working"
docker restart "$NAME" >/dev/null
healthy_within 60 || fail "not answering after a restart"
if docker logs "$NAME" 2>&1 | grep -q 'Moving Clopen'; then fail "a restart replaced the installed Clopen"; fi

step "Stops promptly and cleanly"
start=$(date +%s)
docker stop -t 30 "$NAME" >/dev/null
took=$(( $(date +%s) - start ))
code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
[ "$took" -lt 20 ] || fail "took ${took}s to stop"
[ "$code" = 0 ] || fail "stopped with exit code $code"

printf '\n✓ %s passed\n' "$IMAGE"
