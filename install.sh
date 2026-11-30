#!/usr/bin/env bash
# Clopen on a Linux server, in one command:
#
#   curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo bash
#
# That gives a free https address right away (it changes when Clopen
# restarts). With a domain whose DNS points at this server, https comes from
# Caddy and the address stays:
#
#   curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo CLOPEN_DOMAIN=clopen.example.com bash
#
# It installs Bun and Clopen for a `clopen` user (agents never run as root),
# keeps Clopen running as a systemd service, and prints the link to set it
# up. Run it again to update. Guide: docs/deploy.md

set -euo pipefail

DOMAIN="${CLOPEN_DOMAIN:-}"
APP_USER="${CLOPEN_USER:-clopen}"
PORT="${CLOPEN_PORT:-9141}"
# What to install — a version, or a tarball to try a build before it ships.
PACKAGE="${CLOPEN_PACKAGE:-@myrialabs/clopen@latest}"
MARKER="# Written by the Clopen installer"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
say() { printf '\033[36m›\033[0m %s\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
# Run a step quietly; if it fails, show what it said.
LOG_FILE="$(mktemp)"
trap 'rm -f "$LOG_FILE"' EXIT
quiet() {
	if ! "$@" >"$LOG_FILE" 2>&1; then
		tail -n 30 "$LOG_FILE" >&2
		die "This step failed: $*"
	fi
}

# ── Can this machine run it? ──────────────────────────────────────────────────
[ "$(uname -s)" = Linux ] || die "This installer is for Linux servers. On your own computer: bun add -g @myrialabs/clopen"
[ "$(id -u)" = 0 ] || die "Run it as root: curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo bash"
[ -d /run/systemd/system ] || die "This server has no systemd. Use Docker instead: see docs/deploy.md"
case "$(uname -m)" in
	x86_64 | amd64 | aarch64 | arm64) ;;
	*) die "Clopen runs on 64-bit Intel/AMD or ARM; this is $(uname -m)." ;;
esac
if [ -n "$DOMAIN" ] && ! printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'; then
	die "CLOPEN_DOMAIN should be a name like clopen.example.com, not \"$DOMAIN\"."
fi

bold "Installing Clopen${DOMAIN:+ at https://$DOMAIN}"

# ── System packages: git, unzip for Bun, and what Chrome links to ─────────────
say "System packages…"
if command -v apt-get >/dev/null 2>&1; then
	export DEBIAN_FRONTEND=noninteractive
	quiet apt-get update
	# Newer releases renamed some of these with a t64 suffix; take whichever this one has.
	libs=""
	for lib in libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
		libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 \
		libasound2 libdbus-1-3 fonts-liberation; do
		if apt-cache policy "${lib}t64" 2>/dev/null | grep 'Candidate: [0-9]' >/dev/null; then lib="${lib}t64"; fi
		libs="$libs $lib"
	done
	# shellcheck disable=SC2086
	quiet apt-get install -y --no-install-recommends \
		ca-certificates curl git unzip procps openssh-client $libs
elif command -v dnf >/dev/null 2>&1; then
	quiet dnf install -y ca-certificates curl git unzip procps-ng openssh-clients \
		nss atk at-spi2-atk cups-libs libdrm libxkbcommon libXcomposite libXdamage libXfixes \
		libXrandr mesa-libgbm pango cairo alsa-lib dbus-libs liberation-fonts
else
	command -v curl >/dev/null && command -v git >/dev/null && command -v unzip >/dev/null \
		|| die "Install curl, git and unzip with your package manager, then run this again."
fi

# ── The user Clopen runs as ───────────────────────────────────────────────────
if ! id "$APP_USER" >/dev/null 2>&1; then
	say "Creating the user $APP_USER…"
	useradd --create-home --shell /bin/bash "$APP_USER"
fi
APP_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"
as_user() { su -s /bin/bash -l "$APP_USER" -c "$1"; }

# ── Bun and Clopen, in that user's home ───────────────────────────────────────
BUN="$APP_HOME/.bun/bin/bun"
if [ ! -x "$BUN" ]; then
	say "Bun…"
	quiet as_user 'curl -fsSL https://bun.sh/install | bash'
fi
say "Clopen…"
quiet as_user "'$BUN' add -g '$PACKAGE'"
LAUNCHER="$APP_HOME/.bun/install/global/node_modules/@myrialabs/clopen/bin/clopen.ts"
[ -f "$LAUNCHER" ] || die "Clopen didn't install where expected ($LAUNCHER)."
VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$(dirname "$LAUNCHER")/../package.json" | head -n 1)"

# `clopen` for an admin: as root it runs as the clopen user, on its data.
if [ ! -e /usr/local/bin/clopen ] || grep -q "$MARKER" /usr/local/bin/clopen; then
	cat >/usr/local/bin/clopen <<EOF
#!/bin/sh
$MARKER — runs Clopen's commands as $APP_USER.
if [ "\$(id -u)" = 0 ]; then
	exec su -s /bin/sh -l "$APP_USER" -c 'exec "\$0" "\$@"' "$BUN" "$LAUNCHER" "\$@"
fi
exec "$BUN" "$LAUNCHER" "\$@"
EOF
	chmod 755 /usr/local/bin/clopen
fi

# ── Keep it running ───────────────────────────────────────────────────────────
say "Service…"
was_running=0
systemctl is-active --quiet clopen 2>/dev/null && was_running=1
if [ -n "$DOMAIN" ]; then
	quiet "$BUN" "$LAUNCHER" service install --user "$APP_USER" --port "$PORT"
else
	quiet "$BUN" "$LAUNCHER" service install --user "$APP_USER" --port "$PORT" --tunnel
fi
# A run to update: the service was already up, on the old files.
[ "$was_running" = 1 ] && systemctl restart clopen

# ── https for the domain ──────────────────────────────────────────────────────
if [ -n "$DOMAIN" ]; then
	say "Caddy, for https at $DOMAIN…"
	if ! command -v caddy >/dev/null 2>&1; then
		if command -v apt-get >/dev/null 2>&1; then
			if ! apt-get install -y -qq caddy >/dev/null 2>&1; then
				apt-get install -y -qq gpg >/dev/null
				curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
				curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt >/etc/apt/sources.list.d/caddy-stable.list
				apt-get update -qq
				apt-get install -y -qq caddy >/dev/null
			fi
		elif command -v dnf >/dev/null 2>&1; then
			dnf install -y -q caddy >/dev/null || die "Couldn't install Caddy. Install it (caddyserver.com/docs/install), then run this again."
		else
			die "Install Caddy (caddyserver.com/docs/install), then run this again."
		fi
	fi
	mkdir -p /etc/caddy
	cat >/etc/caddy/clopen.caddy <<EOF
$MARKER
$DOMAIN {
	reverse_proxy localhost:$PORT
}
EOF
	# The package's own Caddyfile is a placeholder page; anything else is kept.
	if [ ! -f /etc/caddy/Caddyfile ] || grep -q '/usr/share/caddy' /etc/caddy/Caddyfile; then
		printf '%s\nimport clopen.caddy\n' "$MARKER" >/etc/caddy/Caddyfile
	elif ! grep -q 'import clopen.caddy' /etc/caddy/Caddyfile; then
		printf '\nimport clopen.caddy\n' >>/etc/caddy/Caddyfile
	fi
	if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep 'Status: active' >/dev/null; then
		ufw allow 80/tcp >/dev/null
		ufw allow 443/tcp >/dev/null
	fi
	systemctl enable caddy >/dev/null 2>&1 || true
	systemctl reload caddy 2>/dev/null || systemctl restart caddy
fi

# ── Where to go now ───────────────────────────────────────────────────────────
say "Starting…"
LOG="$APP_HOME/.clopen/logs/server.log"
for _ in $(seq 1 90); do
	curl -fsS "http://localhost:$PORT/api/health" >/dev/null 2>&1 && break
	sleep 1
done
curl -fsS "http://localhost:$PORT/api/health" >/dev/null 2>&1 \
	|| die "Clopen didn't start. See why: journalctl -u clopen -n 50"

# This start's lines only: the log keeps earlier ones.
since_start() { awk '/Clopen v[0-9]/ { block = "" } { block = block $0 "\n" } END { printf "%s", block }' "$LOG" 2>/dev/null; }
ADDRESS=""
if [ -n "$DOMAIN" ]; then
	ADDRESS="https://$DOMAIN"
else
	# The first start downloads cloudflared before the address exists.
	for _ in $(seq 1 120); do
		ADDRESS="$(since_start | sed -n 's/.*Public https address: \(https:[^ ]*\).*/\1/p' | tail -n 1)"
		[ -n "$ADDRESS" ] && break
		sleep 1
	done
fi
CODE="$(since_start | sed -n 's/.*Setup code: \([A-Z0-9-]*\).*/\1/p' | tail -n 1)"

echo
bold "✓ Clopen v$VERSION is running."
if [ -n "$ADDRESS" ] && [ -n "$CODE" ]; then
	echo "  Set it up: $ADDRESS/#setup/$CODE"
elif [ -n "$ADDRESS" ]; then
	echo "  Open: $ADDRESS"
else
	echo "  The https address isn't up yet. Find it with: clopen status"
fi
if [ -n "$DOMAIN" ]; then
	echo "  (Point $DOMAIN's DNS at this server first, if it doesn't yet — Caddy gets the certificate as soon as it can.)"
else
	echo "  This address is temporary (it changes when the server restarts). For one that stays, run this again with CLOPEN_DOMAIN=your.domain"
fi
echo
echo "  Check the setup:  sudo clopen doctor"
echo "  Can't sign in:    sudo clopen recover"
echo "  Logs:             sudo clopen logs"
echo "  Update:           run this installer again"
