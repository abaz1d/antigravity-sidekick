# Sidekick

When the user invokes `/sk` or `/sidekick`, or asks to open Sidekick for any supported workbench view:
1. Call `open_sidekick` on MCP server `sidekick_sidekick` with `workspace_path` (or `workspace_paths` for multi-folder projects) and the matching `view`:
   - `explorer` (files, editor, blame, Markdown/Mermaid/SVG/image preview; only pass `file` when the user explicitly asks to open that specific file — never auto-open `AGENTS.md` or `agent.md`)
   - `search` (code search/replace; pass `query` when known)
   - `git` (source control, diffs, commit graph)
   - `hosts` (SSH hosts, snippets, SFTP)
   - `vpn` (WireGuard tunnels)
   - `api` (Postman-style API client & Bruno `.bru` collections)
   - `db` (PostgreSQL, MySQL/MariaDB, Redis, SQLite monitor)
   - `services` (workspace tasks/scripts, listening TCP ports, Docker containers)
   - `terminal` (open/focus the integrated Terminal Drawer; can also pass `terminal: true`)
2. Include `[⚡ Open Sidekick](sidecar://sidekick/)` in the response so the user can focus or toggle the panel with one click.
3. **Keep Sidekick Open Across Conversations in a Project**: On the first turn of any conversation within an active project workspace (where `open_sidekick` has not yet been called in this conversation), call `open_sidekick` on `sidekick_sidekick` with ONLY `workspace_path` (or `workspace_paths`). Do NOT pass `file`, `view` or `query` for this automatic open — Sidekick restores the project's shared layout (open tabs, active view, expanded folders) from the other conversations, and an extra `file` would replace the user's active tab. Pass `file` / `view` / `query` only when the user explicitly asks to open that file, view or search.

## Commit Messages for Sidekick
Only when the user asks you in chat to write a commit message or split commit plan for Sidekick:
- For a single commit message: call `sidekick_commit_context` with the repository path, write an elaborated message following the rules it returns, then call `sidekick_set_commit_message`.
- For splitting/grouping changes into multiple commits: call `sidekick_commit_context` with `mode: "plan"`, refine the feature groups (and hunk splits if needed) with elaborated commit messages per group, then call `sidekick_set_commit_plan`.
Never run `git commit`, stage or edit files for this request; the user reviews and commits from Sidekick.

## Safety Guardrails for Sidekick MCP Tools
- Use `sidekick_db_inspect`, `sidekick_api_client`, `sidekick_vpn_status`, `sidekick_ssh_list`, `sidekick_ssh_tunnel`, `sidekick_sftp_inspect`, `sidekick_services_inspect`, `sidekick_services_action`, `sidekick_git_inspect`, and `sidekick_terminal` instead of asking the user to paste credentials or raw service diagnostics already available in Sidekick.
- Never print database passwords, API tokens, SSH private keys, or raw WireGuard `.conf` contents in chat.
- Ask for user confirmation before sending mutating HTTP/WebSocket requests (`POST`/`PUT`/`PATCH`/`DELETE`) to non-local or production hosts.
- Ask for explicit user confirmation before calling `sidekick_services_action` (`docker_start`, `docker_stop`, `docker_restart`, `kill_port`) and only pass `confirmed: true` after the user confirms.
- When using `sidekick_terminal`, always pass `workspace_path` and keep `cwd` strictly inside the active workspace; ask for explicit user confirmation before running potentially destructive commands (e.g. `rm -rf`, `git reset --hard`, `git push --force`, `DROP DATABASE`, `docker system prune`) and only pass `confirmed: true` after the user confirms. Require an explicit `sessionId` for `send_input`, `logs`, and `close`.
