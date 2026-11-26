---
name: sidekick-ops
description: Inspect SSH hosts, terminal snippets, WireGuard VPN status, local listening ports, Docker containers, and workspace scripts via Sidekick. Use when debugging local ports, checking VPN connectivity before accessing internal services, or working with SSH/SFTP and Docker.
---

# Sidekick Ops (SSH, VPN, Ports, Docker & Tasks)

Use Sidekick's read-only ops tools and panel views to diagnose environment issues quickly:

1. **WireGuard VPN status**: Call `sidekick_vpn_status` before troubleshooting unreachable internal databases or APIs. If the user needs to toggle or configure tunnels, call `open_sidekick(workspace_path, view: "vpn")`.
2. **SSH hosts & snippets**: Call `sidekick_ssh_list` to see saved hosts, SSH aliases, and terminal snippets (passwords and keys are never returned). To open an SSH terminal or SFTP dual-pane browser, call `open_sidekick(workspace_path, view: "hosts")`.
3. **Ports, Docker & Workspace Tasks**: Call `open_sidekick(workspace_path, view: "services")` so the user can run `package.json` / `Makefile` / `mise.toml` scripts in the Terminal Drawer, inspect/kill listening ports, or start/stop/tail Docker containers.

Always include `[⚡ Open Sidekick](sidecar://sidekick/)` after opening a panel view.
