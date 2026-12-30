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

```bash
bun add -g @myrialabs/clopen
clopen --open
```

[Features](#features) · [Quick start](#quick-start) · [Run it anywhere](#run-it-anywhere) · [Troubleshooting](#troubleshooting) · [Contributing](#contributing)

---

## Screenshots

| <img src="https://clopen.myrialabs.dev/images/chat-panel.webp" alt="AI chat" /><br />Chat | <img src="https://clopen.myrialabs.dev/images/engines-setting.webp" alt="Agents and accounts" /><br />Agents and accounts |
| :---: | :---: |
| <img src="https://clopen.myrialabs.dev/images/preview-panel.webp" alt="Live browser preview" /><br />Live browser preview | <img src="https://clopen.myrialabs.dev/images/db-client.webp" alt="Database client" /><br />Database client |
| <img src="https://clopen.myrialabs.dev/images/usage-limits.webp" alt="Usage limits of an account" /><br />Usage limits | <img src="https://clopen.myrialabs.dev/images/connectors-setting.webp" alt="Library with integrations" /><br />Library |
| <img src="https://clopen.myrialabs.dev/images/public-tunnel.webp" alt="Public tunnel" /><br />Public links | <img src="https://clopen.myrialabs.dev/images/restore-checkpoint.webp" alt="Checkpoint history" /><br />Checkpoints |

<img src="https://clopen.myrialabs.dev/images/chat-panel-mobile.jpg" width="140" alt="AI Chat on mobile" /> <img src="https://clopen.myrialabs.dev/images/files-panel-mobile.jpg" width="140" alt="File Explorer on mobile" /> <img src="https://clopen.myrialabs.dev/images/git-panel-mobile.jpg" width="140" alt="Git on mobile" /> <img src="https://clopen.myrialabs.dev/images/terminal-panel-mobile.jpg" width="140" alt="Terminal on mobile" /> <img src="https://clopen.myrialabs.dev/images/preview-panel-mobile.jpg" width="140" alt="Browser Preview on mobile" /> <img src="https://clopen.myrialabs.dev/images/db-client-mobile.jpg" width="140" alt="Database Client on mobile" />

---

## Features

### Chat with any agent

- **Eight AI agents** — Claude Code, OpenCode, Codex, GitHub Copilot, Qwen Code, Pi, Cline, and Grok Build. Switch agents in the middle of a chat, or start with OpenCode's free models, no account needed
- **Accounts, models, and effort** — Several accounts per agent, and a model and reasoning effort for each chat
- **Keep typing while it works** — Add to a running task, line up the next message, and see or stop what runs in the background
- **Attach and mention anything** — Files of any size and whole folders, or `@` for files, terminals, git, the preview, databases, notes, and other chats
- **Checkpoints and review** — Go back to any point of a chat with its files restored, and see every file a chat changed, line by line. Your git history stays untouched
- **Find it again** — Search inside a chat, pin and rename chats, or use Quick Search for any project, file, chat, setting, or action
- **Projects your way** — Group, pin, and archive projects, or chat from **Home** without one

### Build

- **Files** — VS Code's Monaco editor with tabs, search and replace, and git blame. Previews for documents, spreadsheets, slides, notebooks, media, and archives, and an image editor
- **Git** — Stage, commit, branch, stash, sync, and resolve conflicts, with commit messages written for you
- **Issues and pull requests** — GitHub, GitLab, Gitea, and Bitbucket: review, comment, follow checks, and merge
- **Worktrees** — Run chats on separate copies of a project, each with its own Neon database branch if you like, then bring the work back
- **Terminal** — Multiple tabs that keep running when you close the browser
- **Live browser preview** — A real browser streamed into your workspace, with device models, a console, and screenshots. Use it yourself or let the AI click, type, and test

### Tools

- **Database client** — PostgreSQL, MySQL, SQL Server, SQLite, MongoDB, and Redis: browse, edit, query, import, and export, also through SSH
- **SSH** — Shell, file transfer, and port forwarding on your servers, plus key management
- **Containers and ports** — See what Docker or Podman runs and what is listening, here or on a server, and stop it
- **Deployments** — Vercel builds, logs, and what is live
- **Notes and tasks** — Notes with images and a task board
- **Usage** — Tokens, cost, provider limits, and budgets for every agent
- **Memory** — Carries decisions and preferences across chats, projects, and agents. Recall runs on your machine

### Set up once, for every agent

- **Skills, subagents, and instructions** — For all projects or just one
- **Integrations** — Connect a service or any MCP server, with OAuth or your own keys, and choose which tools each agent sees
- **Permissions and profiles** — Allow or block tools per agent, and bundle them into sets you pick per chat

### Anywhere, and yours

- **Every device in sync** — Desktop, tablet, and phone, with push notifications. Add a device with a one-time link or QR code
- **Telegram** — Follow and steer your chats from a bot
- **Public links** — Put a local port online through Cloudflare, or share a single file
- **Secure sign-in** — Password or passkey, two-step codes, allowed IP addresses, and alerts on new sign-ins. Saved credentials are encrypted
- **Looks after itself** — One-click installs and updates, health checks, and storage clean-up

---

## Quick Start

You need [Bun](https://bun.sh/) v1.2.12 or newer. Node.js and Deno are not supported.

```bash
bun add -g @myrialabs/clopen
clopen
```

Clopen starts on `http://localhost:9141`, and a short setup asks three things:

1. **Access** — **Just this computer** opens without a password, on this computer only. **My other devices too** asks for a password you choose. Setting up from another device also asks for the setup code Clopen prints when it starts
2. **AI** — OpenCode installs itself and is free to use. Add other agents and sign in to them right there, or later in **Settings → Agents**
3. **Preferences** — Dark mode, font size, message layout, and sound

| Command | What it does |
| --- | --- |
| `clopen` | Start Clopen, or show where it already runs (`--open`, `--port`, `--host`, `--data-dir`, `--tunnel`, `--debug`) |
| `clopen status` | Is it running, and where (`--json` for scripts) |
| `clopen open` | Open it in the browser |
| `clopen logs` | Show the server log (`-f` to follow) |
| `clopen doctor` | Check the setup and say what to fix (`--json` for scripts) |
| `clopen update` | Install the latest version and restart (`--check` to only check) |
| `clopen service install` | Keep Clopen running and start it with the machine (`uninstall`, `status`) |
| `clopen recover` | Can't sign in? Get a one-time sign-in link |
| `clopen reset` | Delete all of Clopen's data (`--yes` to skip the question) |

### Other devices and signing in

- **Add a device** — Open **Remote Access → Add a device** and scan the link, valid for 5 minutes
- **https** — From another device Clopen needs an https address. No domain yet? `clopen --tunnel` gives you a free one
- **Sign-in** — Change the password, add a passkey, or turn on two-step sign-in and allowed addresses in **Settings → Sign-in & Devices**
- **Forgot your password?** — On a device that is still signed in, choose **Forgot it?** when changing it. Otherwise `clopen recover` signs every device out and prints a one-time link to choose a new password. It also turns off two-step sign-in and allowed addresses. No access to the command line? Set `CLOPEN_RECOVERY=1`, restart, and find the link in the logs

---

## Run It Anywhere

On a Linux server, one command installs Clopen, keeps it running, and gives you an https link:

```bash
curl -fsSL https://raw.githubusercontent.com/myrialabs/clopen/main/install.sh | sudo bash
```

With Docker (also Dokploy, Coolify, Portainer):

```bash
docker run -d --name clopen -p 9141:9141 -v clopen_data:/data ghcr.io/myrialabs/clopen
```

Domains, hosting platforms, Kubernetes, and your own proxy: **[docs/deploy.md](docs/deploy.md)**.

---

## Troubleshooting

`clopen doctor` checks the port, https, proxy, disk, memory, and Chrome, and says what to fix. The same check is in **Settings → Machine → Health**.

Port 9141 already in use? Start on another one with `clopen --port 9145`.

---

## Contributing

Bug fixes, features, and better docs are all welcome.

```bash
git clone https://github.com/myrialabs/clopen.git
cd clopen
bun install
bun run dev     # Development server, with its data in ~/.clopen-dev
bun run check   # Type checking
bun run lint    # Linting
bun run test    # Tests
```

Clopen is built with Bun, Elysia, and WebSockets on the server, Svelte 5, Vite, and Tailwind CSS v4 in the browser, and SQLite for its data. Agents are installed in `~/.clopen/stack/engines` and keep their sign-ins and settings in `~/.clopen/engine`, apart from the ones you use in your own terminal.

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines and [DECISIONS.md](DECISIONS.md) for architectural decisions.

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

## Acknowledgments

Clopen works with [Claude Code](https://github.com/anthropics/claude-code), [OpenCode](https://opencode.ai), [Codex](https://github.com/openai/codex), [GitHub Copilot CLI](https://github.com/github/copilot-cli), [Qwen Code](https://github.com/QwenLM/qwen-code), [Pi](https://github.com/earendil-works/pi), [Cline](https://github.com/cline/cline), and [Grok Build](https://docs.grok.com/build), and is built on [Bun](https://bun.sh/) and [Svelte](https://svelte.dev/).

## License

MIT, see [LICENSE](LICENSE).

---

**Repository:** [github.com/myrialabs/clopen](https://github.com/myrialabs/clopen) · **Issues:** [Report a bug or request a feature](https://github.com/myrialabs/clopen/issues)
