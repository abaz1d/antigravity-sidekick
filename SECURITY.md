# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in Sidekick, please **do not open a public GitHub issue**.

Instead, report it privately via GitHub Security Advisories (Private Vulnerability Reporting) on the repository, or contact the maintainers directly with:

- A description of the vulnerability and its potential impact
- Steps to reproduce or a minimal proof of concept
- Any suggested remediation

We aim to acknowledge reports promptly and coordinate a fix before public disclosure.

## Security Model Overview

Sidekick handles local workspaces, OS keychains, SSH/SFTP sessions, database connections, API secrets, and (on macOS) WireGuard root helpers. Key design boundaries include:

- **Credential Storage**: Secrets (SSH passwords, DB passwords, VPN configs) are stored in the OS credential store (macOS Keychain, Linux `secret-tool`, Windows DPAPI), not in plaintext workspace files.
- **Scoped Agent Tools**: Only `open_sidekick`, `sidekick_commit_context`, `sidekick_set_commit_message`, `sidekick_set_commit_plan`, `sidekick_db_inspect`, `sidekick_api_client`, `sidekick_vpn_status`, `sidekick_ssh_list`, `sidekick_ssh_tunnel`, `sidekick_sftp_inspect`, `sidekick_services_inspect`, `sidekick_services_action`, `sidekick_git_inspect`, and `sidekick_terminal` are exposed to the model; remaining destructive UI actions remain UI-only, `sidekick_terminal` input is approved by the user in the Sidekick panel (modes Smart, Strict, Free); no tool argument can approve it. SSH sessions are closed to the agent unless the user allows one tab. Docker and PID actions (`sidekick_services_action`) are approved in the same dialog, except in Free mode.
- **Downloads and Releases**: Drag-out URLs carry a short-lived one-file ticket, never the session token. Release bundles are verified against `SHA256SUMS` before installation.
- **Read-Only Database Inspection**: `sidekick_db_inspect` enforces database-level read-only transactions (`BEGIN READ ONLY` / `ROLLBACK`) for PostgreSQL/MySQL, read-only handles for SQLite, and blocks side-effect functions and `SELECT ... INTO`.
- **Host-Scoped API Secrets**: Agent-triggered API requests (`sidekick_api_client`) only interpolate `.env` and `vars:secret` values for hosts already declared in workspace `.bru` files or loopback, and do not follow redirects.
- **Path & Host Verification**: Workspace file operations block path traversal and escaping symlinks; SFTP/SSH verify `~/.ssh/known_hosts`.
- **macOS WireGuard Root Helper**: `/usr/local/libexec/sidekick-wg-root` validates tunnel names and rejects shell-executing directives (`PreUp`, `PostUp`, `PreDown`, `PostDown`, `SaveConfig`, and unknown directives).
