# ![Lasterm](docs/screenshots/readme-banner.png)

[![Microsoft Store](https://img.shields.io/badge/Microsoft_Store-Get_Lasterm-2563eb?style=flat-square)](https://apps.microsoft.com/detail/9P82QRJ6VDWL)
[![Latest GitHub release](https://img.shields.io/github/v/release/khiops/lasterm?label=release&color=6658d4&style=flat-square)](https://github.com/khiops/lasterm/releases/latest)
[![App license AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-16705a?style=flat-square)](LICENSE)

**A local-first terminal workspace for local shells and SSH hosts.** Arrange terminals side by side, save the hosts you work on, and pick up running sessions when you reconnect. [Build from source](DEVELOPMENT.md)

![Lasterm with a host sidebar, tabs, and split terminals showing a build log, system monitor, and task output](docs/screenshots/workspace.jpg)

## Features

- **Keep sessions running.** Close the interface and reattach with your terminal output restored. Local terminals also survive hub restarts. On SSH hosts that let Lasterm keep an agent running, shells can survive a dropped connection.
- **Organize your workspace.** Put local and remote terminals in tabs and split panes. Group saved hosts and use launch profiles for your shells, working directories and environment.
- **Connect using your SSH setup.** Import hosts from `~/.ssh/config`, reach them through a jump host with ProxyJump, and save local port forwards per host. [SSH port forwarding](docs/SSH_SERVER.md#ssh-ports)
- **Work from the keyboard.** Use the command palette to find hosts, terminals and actions (`Ctrl+Shift+P` by default), and customize application shortcuts in Settings. Set themes and terminal appearance per host or terminal.
- **Use the desktop app or a browser.** Both can attach to the same hub on your computer. Hosts, terminal history and settings stay with your hub.

| Add an SSH host | Find a shortcut |
| --- | --- |
| ![Add Host dialog with SSH config import, connection and ProxyJump fields](docs/screenshots/add-ssh-host.jpg) | ![Keyboard shortcuts dialog over split terminal panes](docs/screenshots/keyboard-shortcuts.jpg) |

## Install

**Windows desktop.** Install Lasterm from the Microsoft Store, or run the following command. The Store delivers desktop updates. [Microsoft Store](https://apps.microsoft.com/detail/9P82QRJ6VDWL)

```powershell
winget install 9P82QRJ6VDWL --source msstore
```

**Standalone hub.** GitHub releases publish a Windows hub and agent binaries for Windows and Linux. Extract the Windows zip as a unit so the hub can load its two native addons. You can build the hub on Linux from source. To check that one of these files, the zip as downloaded, an agent or the checksums, comes from this repository's release workflow, run `gh attestation verify <file> --repo khiops/lasterm --signer-workflow khiops/lasterm/.github/workflows/release.yml` with the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`; files built before this proof was added have none. [GitHub releases](https://github.com/khiops/lasterm/releases) · [Development guide](DEVELOPMENT.md#production-build-single-executable)

## Documentation

| I want to… | Read |
| --- | --- |
| Configure the app or shell profiles | [Configuration reference](docs/CONFIG_REFERENCE.md) |
| Connect to an SSH host or set up port forwarding | [SSH guide](docs/SSH_SERVER.md) |
| Build, test or package Lasterm | [Development guide](DEVELOPMENT.md) |
| Understand the components and how they communicate | [Architecture specification](docs/SPEC.md) |
| See what data Lasterm handles | [Privacy policy](PRIVACY.md) |

## License

lasterm is licensed per component:

| Component | License |
|-----------|---------|
| `lasterm` (CLI), `@lasterm/hub`, `@lasterm/web`, `@lasterm/desktop`, every crate under `crates/` | [AGPL-3.0-only](./LICENSE) |
| [`@lasterm/shared`](./packages/shared) | [MIT](./packages/shared/LICENSE-MIT) OR [Apache-2.0](./packages/shared/LICENSE-APACHE) |

The async PTY library was extracted to its own repository,
[khiops/async-xpty](https://github.com/khiops/async-xpty) (MIT OR Apache-2.0).

The application is AGPL so lasterm stays fully free software and self-hostable — including
when run as a network service. The standalone libraries are permissively dual-licensed for
ecosystem adoption.

**This licensing is permanent.** The launch license is a commitment, not a starting point:
the application components will remain AGPL-3.0-only and the libraries will remain
MIT OR Apache-2.0.

**The project model.** Everything in this repository is free software and stays free for everyone:
the hub, the agent, the desktop and web clients, and session persistence.
Features only organisations need — single sign-on, a control plane over several hubs, audit
retention and compliance exports — may later be offered as separate commercial products that talk
to the hub through its public API. None of that code will ever live in this repository, and nothing
shipped here will move behind a paywall.

See the [development guide](DEVELOPMENT.md) for contribution requirements.
