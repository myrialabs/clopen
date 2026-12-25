<p align="center">
  <img src="https://clopen.myrialabs.dev/favicon.svg" alt="Clopen" width="72" height="72" />
</p>

<h1 align="center">Clopen</h1>

<p align="center">
  <strong>Build more. Switch less.</strong><br />
  All-in-one workspace for AI coding agents
</p>

<p align="center">
  <a href="https://clopen.myrialabs.dev">Website</a> ·
  <a href="https://github.com/myrialabs/clopen/issues">Issues</a> ·
  <a href="https://www.npmjs.com/package/@myrialabs/clopen">npm</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@myrialabs/clopen"><img src="https://img.shields.io/npm/v/@myrialabs/clopen" alt="npm version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/myrialabs/clopen/pulls"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/Built%20with-Bun-black" alt="Built with Bun" /></a>
</p>

<p align="center">
  <img src="https://clopen.myrialabs.dev/images/workspace.webp" alt="Clopen workspace overview" />
</p>

All-in-one workspace for AI coding agents — Claude Code, OpenCode, Codex, Copilot, Qwen Code, Pi, Cline, and Grok Build. Chat, terminal, git, browser preview, database client, and remote access from any device — plus Skills, Subagents, Commands, and MCP connectors to extend every engine.

---

## Screenshots

![AI chat interface](https://clopen.myrialabs.dev/images/chat-panel.webp)

![Engines and accounts](https://clopen.myrialabs.dev/images/engines-setting.webp)

![Database client](https://clopen.myrialabs.dev/images/db-client.webp)

![Browser preview panel](https://clopen.myrialabs.dev/images/preview-panel.webp)

![Integrations settings](https://clopen.myrialabs.dev/images/connectors-setting.webp)

![Public tunnel](https://clopen.myrialabs.dev/images/public-tunnel.webp)

![Checkpoint restore](https://clopen.myrialabs.dev/images/restore-checkpoint.webp)

### Works on Any Device

<img src="https://clopen.myrialabs.dev/images/chat-panel-mobile.jpg" width="140" alt="AI Chat on mobile" /> <img src="https://clopen.myrialabs.dev/images/files-panel-mobile.jpg" width="140" alt="File Explorer on mobile" /> <img src="https://clopen.myrialabs.dev/images/git-panel-mobile.jpg" width="140" alt="Git on mobile" /> <img src="https://clopen.myrialabs.dev/images/terminal-panel-mobile.jpg" width="140" alt="Terminal on mobile" /> <img src="https://clopen.myrialabs.dev/images/preview-panel-mobile.jpg" width="140" alt="Browser Preview on mobile" /> <img src="https://clopen.myrialabs.dev/images/db-client-mobile.jpg" width="140" alt="Database Client on mobile" />

---

## Features

A complete development environment designed around AI-assisted workflows, built to disappear into the background and just work.

- **Multi-Engine Support** — Switch between Claude Code, OpenCode, Codex, GitHub Copilot, Qwen Code, Pi, Cline, and Grok Build as your AI engine, per session
- **Multi-Account Per Engine** — Manage multiple accounts per engine (personal, work, or team) and switch between them instantly per chat session
- **Reasoning Effort Control** — Dial a model's thinking level right from the chat input, using that engine's own levels. Set a default per model in Settings, and the choice is remembered and synced across your devices
- **Integrated Terminal** — Multi-tab xterm.js terminal with full keyboard control and complete ANSI/VT support, right inside your workspace
- **Full Git Management** — Stage, commit, branch, push, pull, stash, log, and resolve conflicts, all from a clean UI
- **Real Browser Preview** — A live browser preview streams directly into your workspace. Interact with your app manually, or let the AI drive: clicking, typing, and scrolling for autonomous visual testing
- **Database Client** — Connect to PostgreSQL, MySQL, SQLite, MongoDB, and Redis. Browse schemas, run queries, and inspect data, with optional SSH tunneling for databases behind a bastion
- **Git-Like Checkpoints** — Multi-branch undo/redo with full file snapshots. Roll back to any point in your AI conversation without touching your actual git history
- **Remote Access** — Add your phone, tablet, or another computer with a one-time link or QR code. Every device stays in sync live: chats, terminals, and the browser preview
- **Monaco File Editor** — VS Code's editor right in the browser. Full syntax highlighting, autocomplete, and live file watching, beside your AI chat
- **Cloudflare Tunnel** — One-click public HTTPS URL for your local dev server. Built-in QR code for instant mobile access. Share your work without deploying
- **Integrations** — Connect a third-party account once and every engine and project can use it. Credentials are sealed at rest with AES-256-GCM. Includes the full MCP surface: browse the official Model Context Protocol registry, connect with OAuth or custom env/headers, control tool exposure per engine, and sync every connector across all your AI engines
- **Skills, Commands & Subagents** — Build reusable Skills, slash Commands, delegated Subagents, shared Instructions, and tool Permissions or Profiles once, synced automatically across every engine
- **Flexible Sign-in** — Password or passkey, two-step sign-in with an authenticator app, allowed IP addresses, alerts on new sign-ins, No Login for this computer only, one-time device pairing links, rate-limited sign-in, and one-time recovery links
- **Stack** — Install AI engines, Git, Chrome, and Cloudflared (for Public Tunnel) from a one-click panel. Engines install on demand into a clopen-managed directory (`~/.clopen/stack/engines`) — isolated from your global setup, no PATH pollution
- **Background Processing** — Chat, terminal, and other processes continue running even when you close the browser — come back later and pick up where you left off
- **Works on Any Device** — Fully responsive across desktop, laptop, tablet, and mobile. Open your workspace from any device and continue exactly where you left off

---

## Quick Start

### Prerequisites

- [Bun.js](https://bun.sh/) v1.2.12+
- At least one supported AI engine — [Claude Code](https://github.com/anthropics/claude-code), [OpenCode](https://opencode.ai), [Codex](https://github.com/openai/codex), [GitHub Copilot CLI](https://github.com/github/copilot-cli), [Qwen Code](https://github.com/QwenLM/qwen-code), [Pi](https://github.com/earendil-works/pi), [Cline](https://github.com/cline/cline), or [Grok Build](https://docs.grok.com/build). All install on demand from **Settings → Stack** after first launch (nothing is bundled into the clopen install), then sign in from **Settings → Engines**

### Installation

```bash
bun add -g @myrialabs/clopen
```

### Update

```bash
clopen update
```

It installs the latest version and restarts a running Clopen onto it. You can also update from **Settings → Updates** in the web UI.

### Usage

```bash
clopen
```

Starts the server on `http://localhost:9141`. Run it again while it runs and it tells you where it is.

| Command | What it does |
| --- | --- |
| `clopen` | Start Clopen (`--open` to open the browser, `--port`, `--host`, `--data-dir`, `--tunnel`, `--debug`) |
| `clopen status` | Is it running, and where (`--json` for scripts) |
| `clopen open` | Open it in the browser |
| `clopen logs` | Show the server log (`-f` to follow) |
| `clopen doctor` | Check the setup and say what to fix (`--json` for scripts) |
| `clopen update` | Install the latest version and restart (`--check` to only check) |
| `clopen service install` | Keep Clopen running and start it with the machine (`uninstall`, `status`) |
| `clopen recover` | Can't sign in? Get a one-time sign-in link |
| `clopen reset` | Delete all of Clopen's data (`--yes` to skip the question) |

### First-Time Setup

On first launch, a setup wizard guides you through:

1. **Sign-in** — **No Login** opens straight to the app on the computer Clopen runs on, and nowhere else. **With Login** asks for a password you choose, and is what lets you use Clopen from your phone or another computer. Opening Clopen from another device the first time? It asks for the setup code Clopen printed when it started
2. **Stack** — Install Git, Chrome, Cloudflared, and any AI engine you don't have yet — straight from the wizard, no terminal needed
3. **AI Engines** — Check installation status for every engine and sign in to the ones you'll use. An engine that isn't installed yet links straight back to the Stack step
4. **Preferences** — Set dark mode, font size, sound notifications, and message layout (Classic cards or Compact lines)

You can turn sign-in on or off anytime in **Settings → Sign-in & Devices**, and add a passkey there to sign in with Face ID, Touch ID or Windows Hello. **Two-step sign-in** there adds a code from an authenticator app (Google Authenticator, Authy, 1Password) after your password, and **Allowed addresses** limits Clopen to the IP addresses you list.

To sign in another of your devices, open **Remote Access → Add a device** and scan the one-time link (valid for 5 minutes).

Clopen opens over **https**, or on the computer it runs on at `http://localhost`. On a server without a domain yet, `clopen --tunnel` gives you a free https address right away.

Forgot your password while a device is still signed in? Choose **Forgot it?** when changing it in Settings, and confirm with a two-step sign-in code or a passkey. Otherwise:

```bash
clopen recover
```

This signs every device out and prints a one-time link that lets you choose a new password. It also turns off two-step sign-in and the allowed addresses, in case you lost your phone or your address changed. Can't run commands on your server (Docker, a hosting panel)? Set `CLOPEN_RECOVERY=1` in its environment and restart — the link appears in the logs.

### Run It Anywhere

On a Linux server, one command installs Clopen, keeps it running and gives you an https link to set it up:

```bash
curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo bash
```

With Docker (also Dokploy, Coolify, Portainer):

```bash
docker run -d --name clopen -p 9141:9141 -v clopen_data:/data ghcr.io/myrialabs/clopen
```

Domains, hosting platforms, Kubernetes and your own proxy: **[docs/deploy.md](docs/deploy.md)**.

---

## Contributing

Clopen is open source and contributions are welcome! Whether it's a bug fix, new feature, or improvement to docs — feel free to open an issue or submit a pull request.

```bash
git clone https://github.com/myrialabs/clopen.git
cd clopen
bun install
bun run dev     # Start development server
bun run check   # Type checking
```

When running in development mode, Clopen uses `~/.clopen-dev` instead of `~/.clopen`, keeping dev data separate from any production instance.

Each AI engine's config/state (credentials, sessions, logs) is isolated under `~/.clopen/engine/<engine>/user/` rather than the engine's global location (`~/.codex`, `~/.copilot`, `~/.qwen`, the OpenCode XDG dirs), so Clopen never mixes with — or disturbs — your own standalone CLI usage.

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines and [DECISIONS.md](DECISIONS.md) for architectural decisions.

---

## Architecture

| Layer | Technology |
|-------|-----------|
| Runtime | Bun.js |
| Frontend | Svelte 5 (runes) + Vite |
| Backend | Elysia + WebSocket |
| Styling | Tailwind CSS v4 |
| Database | SQLite with migrations |
| Terminal | PtyKit (bun-pty) |
| AI Engines | Claude Code, OpenCode, Codex, Copilot, Qwen Code, Pi, Cline, Grok Build |
| DB Client | Postgres, MySQL, SQLite, MongoDB, Redis (+ SSH tunnel) |

---

## Troubleshooting

```bash
clopen doctor
```

Checks the setup — port, https, proxy, disk, memory, Chrome — and says what to fix for each. Also at **Settings → Machine → Health**.

### Port 9141 Already in Use

```bash
clopen --port 9145
```

Or kill the existing process:
```bash
# Unix/Linux/macOS
lsof -ti:9141 | xargs kill -9

# Windows
netstat -ano | findstr :9141
taskkill /PID <PID> /F
```

---

## License

MIT License - see [LICENSE](LICENSE) for details.

---

## Acknowledgments

- [Claude Code](https://github.com/anthropics/claude-code) by Anthropic
- [OpenCode](https://opencode.ai) by Anomaly
- [Codex](https://github.com/openai/codex) by OpenAI
- [GitHub Copilot CLI](https://github.com/github/copilot-cli) by GitHub
- [Qwen Code](https://github.com/QwenLM/qwen-code) by Alibaba Qwen
- [Pi](https://github.com/earendil-works/pi) by Earendil Works
- [Cline](https://github.com/cline/cline) by Cline Bot Inc.
- [Grok Build](https://docs.grok.com/build) (formerly Cursor)
- [Bun](https://bun.sh/) runtime
- [Svelte](https://svelte.dev/) framework

---

## Support

If Clopen is useful to you, consider supporting its development:

| Method | Address / Link |
|--------|----------------|
| Bitcoin (BTC) | `bc1qd9fyx4r84cce2a9hkjksetah802knadw5msls3` |
| Solana (SOL) | `Ev3P4KLF1PNC5C9rZYP8M3DdssyBQAQAiNJkvNmPQPVs` |
| Ethereum (ERC-20) | `0x61D826e5b666AA5345302EEEd485Acca39b1AFCF` |
| USDT (TRC-20) | `TLH49i3EoVKhFyLb6u2JUXZWScK7uzksdC` |
| USDC (BNB Smart Chain, BEP-20) | `0x61D826e5b666AA5345302EEEd485Acca39b1AFCF` |
| Saweria (Indonesia) | [saweria.co/myrialabs](https://saweria.co/myrialabs) |

---

**Repository:** [github.com/myrialabs/clopen](https://github.com/myrialabs/clopen) · **Issues:** [Report a bug or request a feature](https://github.com/myrialabs/clopen/issues)
