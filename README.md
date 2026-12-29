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

Clopen is a workspace for AI coding agents that runs on your own computer or server and opens in any browser. Chat with Claude Code, OpenCode, Codex, Copilot, Qwen Code, Pi, Cline, or Grok Build, next to the files, terminal, git, live browser, databases, and servers your project needs. Start on your laptop, carry on from your phone.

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

### Chat with any engine

- **Eight AI engines** — Claude Code, OpenCode, Codex, GitHub Copilot, Qwen Code, Pi, Cline, and Grok Build. OpenCode's free models work without an account, and you can switch engines in the middle of a chat
- **Many accounts per engine** — Keep personal and work accounts side by side and pick one per chat
- **Reasoning effort** — Choose how hard a model thinks from the chat input, remembered per model
- **Keep typing while it works** — Add to a running task or line up the next message, and see or stop what was left running in the background
- **Attach and mention anything** — Files of any size, whole folders, and `@` mentions for files, terminals, git, the preview, notes, and other chats
- **Checkpoints** — Go back to any point of a chat with its files restored, without touching your git history
- **Review AI changes** — See every file a chat changed, line by line
- **Find it again** — Search inside a chat, pin and rename chats, or press Quick Search to jump to any project, file, chat, setting, or action
- **Home** — Chat without picking a project

### Build

- **File editor** — VS Code's Monaco editor with tabs, live file watching, git blame, and previews for documents, spreadsheets, slides, notebooks, media, and archives
- **Git** — Stage, commit, branch, stash, sync, and resolve conflicts, with commit messages written for you
- **Issues and pull requests** — GitHub, GitLab, Gitea, and Bitbucket inside the Git panel: review, comment, follow checks, and merge
- **Worktrees** — Run chats on separate copies of a project, then bring the work back
- **Terminal** — Multiple tabs with full ANSI/VT support. Sessions keep running when you close the browser
- **Live browser preview** — A real browser streamed into your workspace, with device models, a console, and screenshots. Use it yourself or let the AI click, type, and test
- **Project groups** — Sort projects by client or workplace, and pin or archive them

### Tools

- **Database client** — PostgreSQL, MySQL, SQLite, MongoDB, and Redis: browse, edit, query, import, and export, with SSH tunneling
- **SSH client and keys** — Shell, file transfer, and port forwarding on your servers, and keys created and added to GitHub in one click
- **Containers and ports** — See what Docker or Podman runs and what is listening on this machine, and stop it
- **Deployments** — Vercel builds, logs, and what is live
- **Notes and tasks** — Notes with images and a task board, both of which you can mention in a chat
- **Usage** — Token spend and provider limits for every engine, with budgets
- **Memory** — Remembers decisions and preferences across chats, projects, and engines. Recall runs on your machine

### Extend every engine at once

- **Skills, subagents, and instructions** — Write them once and every engine can use them, for all projects or just one
- **Integrations** — Connect a service once, browse the MCP registry, sign in with OAuth, and choose which tools each engine sees. Credentials are encrypted at rest
- **Permissions and profiles** — Allow or block tools per engine, and bundle them into sets you pick per chat

### Anywhere, and yours

- **Every device in sync** — Works on desktop, tablet, and phone. Add a device with a one-time link or QR code
- **Telegram** — Follow and steer your chats from a Telegram bot
- **Public links** — Put a local port online with one click through Cloudflare, or share a single file
- **Secure sign-in** — Password or passkey, two-step codes, allowed IP addresses, and alerts on new sign-ins
- **One-click installs** — Engines, Git, Chrome, and Cloudflared install from **Settings → Stack**. Engines live in `~/.clopen/stack/engines`, apart from your own setup

---

## Quick Start

### Prerequisites

- [Bun.js](https://bun.sh/) v1.2.12+
- At least one supported AI engine — [Claude Code](https://github.com/anthropics/claude-code), [OpenCode](https://opencode.ai), [Codex](https://github.com/openai/codex), [GitHub Copilot CLI](https://github.com/github/copilot-cli), [Qwen Code](https://github.com/QwenLM/qwen-code), [Pi](https://github.com/earendil-works/pi), [Cline](https://github.com/cline/cline), or [Grok Build](https://docs.grok.com/build). All install on demand from **Settings → Stack** after first launch (nothing is bundled into the clopen install), then sign in from **Settings → Engines**. OpenCode's free models need no account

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
bun run lint    # Linting
bun run test    # Tests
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
