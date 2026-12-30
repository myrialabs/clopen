# Claude Code Guidelines

This document provides guidelines for Claude Code when working on the Clopen project.

---

## WORK PROTOCOL

### Before Coding

1. Identify which stage is currently being worked on
2. Understand the specific task that needs to be completed
3. **For PR-related tasks** (e.g., "review PR #123", "check PR X"), read `MAINTAINERS.md` first to understand the PR workflow, review process, and maintainer conventions

### During Coding

- Follow agreed-upon architecture and patterns
- Do not change technical decisions without discussion
- Ensure code matches the established folder structure
- Use chosen libraries and frameworks
- Run the app to see UI and behaviour changes for yourself — see [Live Testing](#live-testing)

### After Coding

- Run `bun run check` and `bun run lint`; add `bun run test` when the change touches tested logic
- Do not create any .md files unless explicitly instructed
- Hand back the three artifacts from CONTRIBUTING.md → Delivering a Change:
  - Branch: `<type>/<description>` — lowercase, kebab-case, concise
  - One commit: `<type>(<scope>): <subject>` (imperative, lowercase, no period) **plus a body** — what broke, why it happened, what the change does about it, wrapped at 72 columns
  - PR description from the template, ready to paste — or a PR comment if the work extends an open PR
  - Do NOT create the branch, commit, or PR automatically — draft all three for review

---

## IMPORTANT RULES

1. Be **CONSISTENT** with previously made decisions
2. **COMMUNICATE** if existing plans need to be changed
3. **STOP** after each stage for review

---

## PROJECT-SPECIFIC GUIDELINES

### Runtime & Package Manager

- **Bun-only project** — Node.js and Deno are NOT supported
- Always use `bun` commands (never npm/pnpm/yarn)
- Runtime checks exist in `bin/clopen.ts` and `backend/index.ts`

### Architecture

- **Backend:** Bun + Elysia with WebSocket architecture
- **Frontend:** Svelte 5 with runes system ($state, $derived, $effect)
- **Database:** SQLite with migration system

### Code Style

- TypeScript throughout the entire codebase
- Use `const` by default; use `let` only when reassignment is needed
- In `.svelte` files: `let` for `$state` and `$bindable`; `const` for `$derived`, `$props`, functions
- Use Svelte 5 runes for state management (not traditional stores)
- Follow Tailwind CSS v4 conventions
- Use custom logger module (`debug`) instead of console.*

### Testing

- Run `bun run check` for type checking, `bun run lint` for linting, `bun run test` for the suite (`--isolate`, data in `~/.clopen-test`)
- Always run tests through the script: `bun run test` for the suite, `bun run test path/to/file.test.ts` (or a name filter) for a subset — never bare `bun test`. The suite only passes with `--isolate`, which Bun takes from the command line only, so the preload aborts a multi-file run that lacks it
- Run tests from the repository root — `bunfig.toml` there preloads `backend/test-preload.ts`, which pins the run to `~/.clopen-test` even when the shell inherited `NODE_ENV=production` or `CLOPEN_DATA_DIR` from a running Clopen
- Test cleanups delete only rows the test created — never `DELETE FROM <table>` without a `WHERE`, never a sweep over shared data like every global note collection
- Ensure all checks pass before committing

### Live Testing

A change to the UI or to runtime behaviour is not done until it was seen working. `bun run dev` and `bun run build` are allowed for that, on an instance that shares nothing with the owner's:

```bash
T=/tmp/clopen-live-test && mkdir -p $T/home $T/data $T/projects
env -u CLAUDE_CONFIG_DIR HOME=$T/home CLOPEN_DATA_DIR=$T/data CLOPEN_PORT=9461 bun run dev
```

- Never test on the owner's running Clopen (port 9141), on `~/.clopen` or `~/.clopen-dev`, or on a real project. `HOME` is replaced too, because engines, git and SSH read from it
- Use projects made for the test, or a copy of an existing one placed under `$T/projects` — never the original
- Never try a destructive action (delete, reset, clear data) anywhere but on that instance
- Check phone, tablet and desktop widths, light and dark, and a Font Size other than the default
- Stop the instance and delete `$T` when finished. Say in the hand-off what was seen live and what was not

### UI

- Every overlay is drawn by `OverlaySurface`, through `Modal`, `Dialog`, `Alert`, `MenuSurface` or `ContextMenu`. Do not build another backdrop, sheet, transition or `fixed inset-0` layer
- On a phone nothing floats with gaps around it: short content is a bottom sheet that rises from below, long content fills the screen and slides in from the side like a page
- Form controls have one look, set in `app.css`: write a plain `<input type="checkbox">`, `<input type="radio">` or `<select>` without styling it, and give text fields the `field` class. Use `Switch` for a setting that applies at once, `Slider` for a range, `SearchField` above a list and `Tabs` for the parts of a page
- A full view sizes itself with Modal's `frame` (`compact`, `narrow`, `page`, `wide`), not with classes of its own
- A full view starts with `ViewHeader`: ✕ on the right of a desktop, one step back on the left of a phone. Give Modal an `onBack` when the view has pages of its own, and use `SideMenuModal` for a menu beside its content
- Something that just happened is a toast (`showSuccess`, `showError`, `showCopied`): "Branch created", "Could not push" with the reason as the message, never "Error" or "Failed". Something that is true right now is a banner: one entry in `stores/ui/app-banners.svelte.ts`
- What the code calls an engine (Claude Code, OpenCode, Codex…) is an **agent** in everything a user reads: labels, errors, README. Code, database and folder names keep `engine`
- Ask `$frontend/stores/ui/viewport.svelte` whether this is a phone, a compact screen or touch; do not read `innerWidth` or `matchMedia` in a component
- Size text and spacing in `rem` (Tailwind's scale), not `px`, so Settings → Font Size applies; lint rejects pixel sizes. A size the code has to calculate with goes through `rem()` from `$frontend/utils/rem`

### Communication

- Report progress after each significant change
- Ask for clarification when requirements are unclear
- Discuss architectural changes before implementation

---

## DO NOT

- Test against the owner's own Clopen, its data, or their projects (see Live Testing)
- Create documentation files without request
- Proceed without confirmation after each stage
- Use console.* directly (use debug module instead)
- Change technical stack decisions independently

---

## DO

- Follow established patterns
- Run `bun run check` and `bun run lint` after coding
- Stop and wait for confirmation between stages
- Communicate before making significant changes
- Use TypeScript throughout
- Follow Svelte 5 runes system
- Use debug module for logging
