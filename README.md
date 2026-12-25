<p align="center">
  <a href="https://github.com/exxello/XellCode">
    <img src="./assets/prod/xell-black-web-icon-192x192.png" width="80" height="80" alt="XellCode logo" />
  </a>
</p>

<h1 align="center">XellCode</h1>

<p align="center">The open-source control plane for coding agents with pluggable version control and multi-PC load balancing.</p>

<p align="center">
  <a href="https://github.com/exxello/XellCode"><strong>GitHub</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

XellCode runs the coding agents on your machines and gives them one fast interface across desktop, web, and mobile. Start a thread at your desk, distribute Perforce Streams or workspace runs across your local Tailscale PCs, and review or approve work from anywhere.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent.

> **Unofficial Fork Notice:** XellCode is an independent, unofficial fork based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, sponsored by, or endorsed by T3 Tools, Inc. See [Attribution & Trademarks](#attribution--trademarks).

## What you get

- **Your subscriptions.** XellCode does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Modular version control plugins.** Built on a pluggable VCS core with Epic Lore enabled by default, Perforce Streams support, optional Git plugin support, and runtime external ESM plugins.
- **Multi-PC Tailscale load balancing.** Spread agent workloads across local machines over Tailscale with live active-run routing and Perforce shelve handoffs.
- **Desktop, web, and phone.** One server, and every client shows the same threads across desktop (Electron), web, and mobile (iOS and Android).
- **Fast.** Built for responsiveness with low wire overhead across local networks and remote connections.

## Quick start

### Command line

XellCode exposes the `xellcode` CLI command (with a `t3` alias kept for compatibility) and stores state in `~/.xellcode` by default (configurable via `XELLCODE_HOME`, falling back to `T3CODE_HOME`).

```bash
# Install dependencies and start the dev environment
vp i
vp run dev
```

### Sign in to an agent

XellCode needs at least one coding agent installed and signed in—for example [Claude Code](https://claude.com/product/claude-code) (`claude auth login`) or [Codex CLI](https://developers.openai.com/codex/cli) (`codex login`).

See [Provider setup](./docs/user/install.md#providers) and the [development runbook](./docs/operations/00_development.md#first-checkout) for building desktop, web, and mobile clients from source.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Attribution & Trademarks

XellCode is an unofficial community fork built on top of the open-source T3 Code codebase (MIT-licensed). XellCode is maintained independently at [exxello/XellCode](https://github.com/exxello/XellCode) and is not affiliated with or endorsed by T3 Tools, Inc.

The upstream trademark policy is preserved in [TRADEMARK.md](./TRADEMARK.md). All XellCode names, geometric `XC` marks, and application icons replace the upstream T3 Code branding.
