---
version: 1
slug: "src-ui-hosts-sftp-mjs"
primary_target: "src/ui/hosts_sftp.mjs"
related_targets: ["src/ui/ssh_tab.mjs","src/ui/ssh_admin.mjs","src/ui/app.mjs","src/ui/styles.css","src/ui/vscode_parity.css","src/server.mjs"]
---

# Surface Brief — Sidekick SSH Hosts, Terminal Workbench & Dual-Pane SFTP

- **Mode:** Operate
- **Scope:** Redesign the SSH Hosts module across [hosts_sftp.mjs](src/ui/hosts_sftp.mjs), [ssh_tab.mjs](src/ui/ssh_tab.mjs), [ssh_admin.mjs](src/ui/ssh_admin.mjs), [app.mjs](src/ui/app.mjs), [styles.css](src/ui/styles.css), [vscode_parity.css](src/ui/vscode_parity.css), and a `test` probe action on `sidekick_ssh_hosts` in [server.mjs](src/server.mjs) — covering the SSH Hosts Sidebar (live session signal strips, segmented `Hosts | Tunnels | Snippets` filter, `.db-conn-form`-parity forms with password eye-toggle, compact `.db-check-row`, and Test Connection), the Unified SSH Workbench (`Terminal | SFTP | Tunnels | Config` switcher inside SSH tabs, icon-only Contextual Rail toggle with Quick Snippets & active tunnels, and icon-only toggle to split Dual-Pane SFTP below the active Terminal), and aligned SFTP auth/transfer polish.
- **Constraints:** Preserve all existing tests (`test/sftp_termius.test.mjs`, `test/ssh_hosts_extended.test.mjs`, `test/ssh_admin_features.test.mjs`, `test/terminal_copy.test.mjs`, `test/settings_view.test.mjs`, `test/terminal_vscode_parity.test.mjs`) including `.hosts-root-header` (`__hosts__`, `__snippets__`), `.tree-guide` indent lines, `#hostQuickInput`, `#hfGroup`, `data-host-add-group`, `data-host-copy`, `data-snip-copy`, `snippet-card-cmd sk-sensitive`, `id="sfCommand" class="hosts-textarea sk-sensitive"`, `btnSshCopy`, SFTP pane selectors, and `.sk-sensitive` Privacy Mode masking.
- **Confirmed choice:** User chose **Option 1 (`Unified SSH Workbench + Contextual Rail`)** in [ssh-hosts-prototype.html](.impeccable/mocks/ssh-hosts-prototype.html), with icon-only rail toggle and an icon toggle to reveal Dual-Pane SFTP directly below Terminal.

## Direction contract

THESIS: Every SSH surface — sidebar host/snippet/tunnel list, DB-parity host configuration form, xterm terminal, dual-pane SFTP, and port-forward route map — operates inside one unified Liner-Note Studio Workbench where 3px live telemetry strips, a compact `Terminal | SFTP | Tunnels | Config` mode bar, and an icon-toggled Contextual Rail replace scattered forms and siloed tabs.

OWN-WORLD: Inherits Sidekick's Liner-Note Studio Workbench tokens (`--sk-editor-bg`, `--sk-sidebar-bg`, `--sk-tabbar-bg`, `--sk-border`, `--sk-focus`, `--sk-git-added`, `--sk-git-modified`, `--sk-git-deleted`) across Dark, Light, and curated themes, with tabular monospace endpoints/ports, dot-matrix topology canvas in `Tunnels`, solid Emerald/Cobalt curves for active tunnels, and dashed Amber curves for idle routes.

STORY: Developers glance at the SSH Hosts sidebar's 3px live strips and clean two-line cards, test or save host credentials with password reveal and inline probe feedback, open a server into the unified SSH Workbench, run snippets or toggle tunnels from the Contextual Rail, and pop open Dual-Pane SFTP right underneath the terminal without losing shell context.

FIRST VIEWPORT: Top segmented mode switcher (`Terminal | SFTP | Tunnels | Config`) paired with endpoint summary and icon-only toggles for SFTP-below-Terminal and the collapsible Host Context Rail (Quick Snippets, Port Forwarding controls, Route & Identity); center xterm terminal (or split Terminal + Dual-Pane SFTP); right-side `.db-conn-form`-parity sidebar with 3px live signal strips. Signature interaction: toggling SFTP-below-Terminal splits Dual-Pane SFTP directly beneath the live xterm shell while clicking any snippet in the Contextual Rail injects and runs it in the active pane.

FORM: Unified SSH Workbench + Contextual Rail (dealt lead index 5 from surface roll, refined in `.impeccable/mocks/ssh-hosts-prototype.html`), seed:aade164b87fe74eb.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
