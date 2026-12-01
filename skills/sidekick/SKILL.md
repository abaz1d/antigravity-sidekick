---
name: sidekick
description: Open and drive the Sidekick right-sidebar workbench in Antigravity Desktop (File Explorer with Rich Preview, Code Search, Source Control, SSH/SFTP, WireGuard VPN, API Client, Database Monitor, and Services/Ports/Docker/Tasks).
---

# Sidekick Workbench

Use the `open_sidekick` MCP tool (server `sidekick_sidekick`) to open or update the Sidekick side panel beside the active conversation.

## Deep-Link Parameters (`open_sidekick`)
1. Always pass `workspace_path` (or `workspace_paths` for multi-folder projects) so Sidekick opens on the active workspace.
2. Choose the matching `view`:
   - `explorer` (default): browse files, edit code, view GitLens blame, or open Rich Preview (Markdown, Mermaid, SVG, Images). Only pass `file: "relative/path"` when the user explicitly asked to open that file (never auto-open `AGENTS.md` or `agent.md`).
   - `search`: code search & replace. Pass `query: "<term>"` to jump straight to matches.
   - `git`: Source Control changes, inline diffs, commit graph, and branch actions.
   - `hosts`: SSH Hosts, terminal command snippets, and dual-pane SFTP browser.
   - `vpn`: WireGuard VPN tunnel manager.
   - `api`: API Client with Postman-style UI and Bruno `.bru` workspace collections.
   - `db`: Database Monitor for PostgreSQL, MySQL/MariaDB, Redis, and SQLite.
   - `services`: Workspace Tasks/Scripts (`package.json`, `Makefile`, `mise.toml`), Listening TCP Ports, and Docker Containers.
3. Calling `open_sidekick` again updates the already-open Sidekick panel in place.

## Companion Read/Test MCP Tools
- `sidekick_db_inspect`: read-only database inspection using `.env` or saved connections.
- `sidekick_api_client`: list, import, save, convert, and run `.bru` API requests.
- `sidekick_vpn_status`: read-only check of WireGuard tunnel status.
- `sidekick_ssh_list`: read-only list of configured SSH hosts and snippets.
- `sidekick_services_inspect`: read-only inspection of workspace tasks, listening TCP ports, Docker containers, and container logs.

Always include `[⚡ Open Sidekick](sidecar://sidekick/)` after opening or updating the panel.
