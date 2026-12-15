---
name: sidekick-ops
description: Inspect SSH hosts, terminal snippets, WireGuard VPN status, local listening ports, Docker containers, and workspace scripts via Sidekick. Use when debugging local ports, checking VPN connectivity before accessing internal services, or working with SSH/SFTP and Docker.
---

# Sidekick Ops (SSH, VPN, Ports, Docker & Tasks)

Use Sidekick's read-only ops tools and panel views to diagnose environment issues quickly:

1. **WireGuard VPN & DNS status**: Call `sidekick_vpn_status` before troubleshooting unreachable internal databases or APIs (also reports `staleDns` and macOS `dns` servers). If the user needs to toggle or configure tunnels, call `open_sidekick(workspace_path, view: "vpn")`.
2. **SSH hosts, tunnels & SFTP**:
   - Call `sidekick_ssh_list` to see saved hosts, SSH aliases, port-forwarding rules, and terminal snippets (passwords and keys are never returned).
   - Call `sidekick_ssh_tunnel` (`action: "list" | "start" | "stop"`) to manage saved SSH port-forwarding tunnels by `hostId` and rule `index`.
   - Call `sidekick_sftp_inspect` (`action: "connect" | "list_remote" | "read_file" | "disconnect"`) for read-only remote directory/log inspection using saved `hostId`.
   - To open an interactive SSH terminal or SFTP dual-pane browser, call `open_sidekick(workspace_path, view: "hosts")`.
3. **Ports, Docker, System & AI Usage**: Call `sidekick_services_inspect` (`action: "snapshot" | "list_tasks" | "list_ports" | "list_docker" | "docker_logs" | "system" | "ai_quota" | "ai_usage"`) for read-only diagnostics. To start/stop/restart containers or kill a port PID, call `sidekick_services_action` (it may wait for the user to approve it in the Sidekick panel; if it is rejected or times out, do not do it another way), or call `open_sidekick(workspace_path, view: "services")`.
4. **Integrated Terminal Drawer (`sidekick_terminal`)**: Use `sidekick_terminal` to open or run commands/tasks directly in Sidekick's Terminal Drawer tabs (`TerminalManager`):
   - `open` / `run`: pass `workspace_path`, optional `cwd` (must be inside the workspace), optional `title` (custom tab label, e.g. `"auth-service"`), optional `command` or `task` (from `package.json`, `Makefile`, `mise.toml`, etc.), optional `sessionId` (to focus/run in an existing tab), and `focusDrawer: true` (default). Safe for batch launches (e.g. multiple services with distinct `title` and `cwd`).
   - `list`: list active Sidekick terminal sessions (`sessionId`, `title`, `cwd`, `pid`, `status`).
   - `logs`: read recent output lines (`sessionId` required, optional `tail`).
   - `send_input`: send text/input to a session (`sessionId` required, `input`, optional `submit: true`).
   - `close`: terminate a specific session (`sessionId` required — never closes arbitrary shells without `sessionId`).
   - **Security Guardrails**: Always pass `workspace_path` and ensure `cwd` stays inside the active workspace. Commands may wait for the user to approve them in the Sidekick panel. If one is rejected or times out, tell the user; do not rephrase it or run it another way. SSH tabs are closed to you unless the user turns on Allow Agent Access.

Always include `[⚡ Open Sidekick](sidecar://sidekick/)` after opening a panel view.
