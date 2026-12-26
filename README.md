**S9 Code** is soupslurpr’s unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It adds supervised computer use and a locally packaged Arch build. S9 Code is not affiliated with or endorsed by T3 Tools, Inc. [Computer use](docs/user/computer-use.md) · [Arch installation and updates](docs/operations/local-arch-package.md)

<p align="center">
  <img src="./apps/web/public/s9-icon.svg" width="80" height="80" alt="S9 Code logo" />
</p>

<h1 align="center">S9 Code</h1>

<p align="center">The open-source control plane for coding agents.</p>

<p align="center">
  <a href="./docs/operations/local-arch-package.md"><strong>Install (Arch)</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://t3.codes">Upstream T3 Code</a> ·
  <a href="https://discord.gg/jn4EGJjrvv">Upstream Discord</a>
</p>

S9 Code runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, S9 Code can control it.

## What you get

- **Your subscriptions.** S9 Code does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads. There are apps for iOS and Android.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Fast.** Performance is a feature here. We measure it, and we treat a dropped frame as a bug.
- **Open.** Source code is MIT licensed. If you don't like something, fork it under your own branding (see [Trademarks and forks](#trademarks-and-forks)).

## Install

This fork is distributed as a local Arch package and from source. The package-manager and store builds below it install upstream T3 Code, not S9 Code.

### Arch Linux (fork build)

Follow [Local Arch operations](./docs/operations/local-arch-package.md) to build, clean-install, update, and audit the fork package (`t3code-soupslurpr-bin`). That page is the exact, ordered procedure; do not improvise around it.

### Build from source

Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works. The server command is still `t3`.

### Sign in to an agent

S9 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install](./docs/user/install.md) covers nightly builds, AppImage, WSL, and NixOS for upstream builds.

### Upstream T3 Code builds

To install the official upstream product instead, use [Download T3 Code](https://t3.codes/download) for macOS, Windows, or Linux, the [App Store](https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code) phone apps, [app.t3.codes](https://app.t3.codes), or a package manager:

| Platform       | Command                                                              |
| -------------- | -------------------------------------------------------------------- |
| macOS          | `brew install --cask t3-code`                                        |
| Windows        | `winget install T3Tools.T3Code` or `scoop install extras/t3code`     |
| Arch Linux     | `yay -S t3code-bin`                                                  |
| Nix            | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`         |
| Debian, Ubuntu | `.deb` from [Releases](https://github.com/pingdotgg/t3code/releases) |

The upstream command line (`curl -fsSL https://t3.codes/install.sh | sh`, `irm https://t3.codes/install.ps1 | iex` on Windows, or `npx t3@latest`) also installs upstream T3 Code. This fork refuses upstream update feeds; update S9 Code with the Arch procedure above.

## "Wait, what are you selling me?"

Nothing. Upstream built T3 Code because they wanted the best possible development experience with agents. They were inspired by existing solutions like the Codex desktop app, Conductor, Claude Desktop and Cursor Glass, but none met their bar.

They wanted something performant, remote-ready, and truly open. If they ever go the wrong direction, they want you to have everything you need to fork the source code and build the tool that you want, under your own name and branding. S9 Code is one such fork.

## Documentation

The guides below are inherited from upstream T3 Code and still use that name; they describe the same product behavior in this fork.

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

Upstream has limited review capacity. Small, focused fixes are the most likely to be merged upstream. Features need an approved discussion first.

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before you report a bug or open a pull request.
- Put upstream feature requests in [Ideas](https://github.com/pingdotgg/t3code/discussions/categories/ideas). Report fork-specific issues (supervised computer use, the Arch package, SSH binding, branded builds) on this fork.
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout).
- Get help in the upstream [Discord](https://discord.gg/jn4EGJjrvv).

## Upstream attribution and license

S9 Code is an unofficial fork based on the T3 Code source code from [pingdotgg/t3code](https://github.com/pingdotgg/t3code) (T3 Tools, Inc.). The source code in this repository is licensed under the [MIT License](./LICENSE). Retained third-party notices are listed in [CREDITS](./CREDITS).

## Trademarks and forks

The MIT license applies **only to the source code**. It does not grant any rights to T3 Tools, Inc.'s trademarks, branding, or trade dress, including the **T3 Code** name, wordmark, logos, and application icons.

If you fork, redistribute, or build on T3 Code's source code:

- **Use your own branding.** Replace the T3 Code name, wordmark, logos, and application icons in any public fork, redistributed build, website, package, or app store listing.
- **Be explicitly clear that your project is unofficial.** Do not use the T3 Code name, wordmark, logo, or branding in your own projects without making it unmistakably clear that your project is unofficial and not affiliated with or endorsed by T3 Tools, Inc.

Using T3 Tools, Inc.’s name, wordmark, logo, or branding in a way that suggests official status or affiliation is trademark infringement and unlawful. **Any project indicating or implying that it is an official version of T3 Code when it is not will be pursued to the full extent of the law.**

See [TRADEMARK.md](./TRADEMARK.md) for the full trademark and branding policy.
