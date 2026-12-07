---
name: sk
description: Ultra-fast shortcut slash command (/sk) to open and drive any Sidekick workbench view (Explorer, Search, Git, SSH/SFTP, VPN, API Client, Database Monitor, Services/Ports/Docker/Tasks) in Antigravity Desktop.
---

# /sk Quick Sidekick Launcher

When this skill or slash command `/sk` is invoked, immediately open or update the Sidekick panel using the `open_sidekick` tool on MCP server `sidekick_sidekick`.

## Routing Rules
- Always pass `workspace_path` set to the active workspace root (or `workspace_paths` when multiple workspace roots are active).
- Route the `view` argument based on the user's input:
  - `git`, `diff`, `commit`, `branch`, `scm` -> `view: "git"`
  - `ssh`, `sftp`, `host`, `hosts`, `server` -> `view: "hosts"`
  - `vpn`, `wireguard`, `wg` -> `view: "vpn"`
  - `api`, `rest`, `http`, `postman`, `bruno`, `bru`, `curl` -> `view: "api"`
  - `db`, `database`, `sql`, `postgres`, `mysql`, `redis`, `sqlite` -> `view: "db"`
  - `services`, `ports`, `port`, `docker`, `tasks`, `scripts` -> `view: "services"`
  - `terminal`, `term`, `shell`, `drawer` -> `view: "terminal"` (or `terminal: true`)
  - Search query provided (e.g. `/sk search foo` or `/sk find foo`) -> `view: "search"` and `query: "<term>"`
  - Relative file path provided -> `view: "explorer"` and `file: "<relative/path>"`
  - Otherwise -> `view: "explorer"`
- Confirm concisely and include the quick focus pill: `[⚡ Open Sidekick](sidecar://sidekick/)`.
