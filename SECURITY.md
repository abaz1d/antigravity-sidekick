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
- **Scoped Agent Tools**: Only `open_sidekick`, `sidekick_db_inspect`, `sidekick_api_client`, `sidekick_vpn_status`, and `sidekick_ssh_list` are exposed to the model; destructive UI actions remain UI-only.
- **Read-Only Database Inspection**: `sidekick_db_inspect` enforces database-level read-only transactions (`BEGIN READ ONLY` / `ROLLBACK`) for PostgreSQL/MySQL, read-only handles for SQLite, and blocks side-effect functions and `SELECT ... INTO`.
- **Host-Scoped API Secrets**: Agent-triggered API requests (`sidekick_api_client`) only interpolate `.env` and `vars:secret` values for hosts already declared in workspace `.bru` files or loopback, and do not follow redirects.
- **Path & Host Verification**: Workspace file operations block path traversal and escaping symlinks; SFTP/SSH verify `~/.ssh/known_hosts`.
- **macOS WireGuard Root Helper**: `/usr/local/libexec/sidekick-wg-root` validates tunnel names and rejects shell-executing directives (`PreUp`, `PostUp`, `PreDown`, `PostDown`, `SaveConfig`, and unknown directives).
