---
name: sidekick-ops
description: Inspect SSH hosts, terminal snippets, WireGuard VPN status, local listening ports, Docker containers, and workspace scripts via Sidekick. Use when debugging local ports, checking VPN connectivity before accessing internal services, or working with SSH/SFTP and Docker.
---

# Sidekick Ops (SSH, VPN, Ports, Docker & Tasks)

Use Sidekick's read-only ops tools and panel views to diagnose environment issues quickly:

1. **WireGuard VPN status**: Call `sidekick_vpn_status` before troubleshooting unreachable internal databases or APIs. If the user needs to toggle or configure tunnels, call `open_sidekick(workspace_path, view: "vpn")`.
2. **SSH hosts & snippets**: Call `sidekick_ssh_list` to see saved hosts, SSH aliases, and terminal snippets (passwords and keys are never returned). To open an SSH terminal or SFTP dual-pane browser, call `open_sidekick(workspace_path, view: "hosts")`.
3. **Ports, Docker & Workspace Tasks**: Call `sidekick_services_inspect` (`action: "snapshot" | "list_tasks" | "list_ports" | "list_docker" | "docker_logs"`) to inspect workspace tasks (`package.json`, `Makefile`, `mise.toml`), listening TCP ports, Docker containers, or container logs without opening UI. Call `open_sidekick(workspace_path, view: "services")` when the user wants to run scripts in the Terminal Drawer, terminate ports, or start/stop/restart containers visually.

Always include `[⚡ Open Sidekick](sidecar://sidekick/)` after opening a panel view.
