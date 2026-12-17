---
version: 1
slug: "src-ui-vpn-view-mjs"
primary_target: "src/ui/vpn_view.mjs"
related_targets: ["src/ui/styles.css","src/vpn.mjs"]
---

# Surface Brief — Sidekick VPN Module

- **Mode:** Operate
- **Scope:** Redesign the VPN module in [vpn_view.mjs](src/ui/vpn_view.mjs) and [styles.css](src/ui/styles.css) — covering the VPN Sidebar (pinned active/failed section, 3px signal strips, inline IP/endpoint/DNS peek, FULL/SPLIT routing tag, compact Stale DNS repair strip, macOS Menu Bar footer), and the VPN Workbench tab (2-tier contextual header + segmented mode switcher `Overview | Routing & DNS | Config`, structured Interface & Peer signal panels, integrated Config/Keychain editor, and collapsible Route & Security Guard Right Inspector rail that folds into a bottom stack under narrow widths).
- **Constraints:** Preserve all existing VPN tests (`test/vpn.test.mjs`, `test/vpn_standalone.test.mjs`, `test/network_dns.test.mjs`) including `#wgEditorForm`, `#wgEditName`, `#wgEditConf`, `#wgEditProtocol`, `#btnVpnRepairDns`, `'Repair network'`, `[data-vpn-select]` single-click/double-click timing, `.vpn-dot` status classes (`connected`, `connecting`, `failed`), Privacy Mode masking (`.sk-sensitive`), and all 12 Light/Dark `--sk-*` workbench themes.
- **Confirmed choice:** User selected `2-Tier Workbench + Route-Guard Rail` (`optionId: "vpn-assigned"`, `buildPath: "code"`).

## Direction contract

THESIS: The VPN sidebar and detail tab operate inside one unified 2-Tier Workbench + Route-Guard Rail layout where a pinned active-tunnel strip, inline endpoint/IP peek, segmented `Overview | Routing & DNS | Config` switcher, and a contextual Route & Security Guard inspector replace vertically stacked generic `.wg-card` boxes.

OWN-WORLD: Inherits Sidekick's Liner-Note Studio Workbench tokens (`--sk-editor-bg`, `--sk-sidebar-bg`, `--sk-tabbar-bg`, `--sk-border`, `--sk-focus`, `--sk-git-added`, `--sk-git-modified`, `--sk-git-deleted`, `--sk-error-fg`) across all 12 Dark and Light themes, with `3px` leading signal-strip rows, `1px` hairline seams, zero resting drop shadows, and `tabular-nums` monospace telemetry.

STORY: Developers glance at the VPN sidebar to see active/failed tunnels pinned at the top, expand an inline peek to verify endpoint/IP/DNS without switching tabs, open a tunnel to scan its live status bar and segmented `Overview | Routing & DNS | Config` workspace, inspect split-vs-full AllowedIPs, Stale DNS health, and Keychain/Root Helper posture in the Route & Security Guard rail, and edit or toggle tunnels in one click.

FIRST VIEWPORT: Top segmented mode switcher (`Overview | Routing & DNS | Config`) paired with primary lifecycle actions (`Activate/Deactivate`, `Edit`, `Export`, `Delete`); contextual status strip showing dot, status, protocol/engine tag, `SPLIT` or `FULL` routing badge, local address, and `lastStatusChange`; 2-column body with Interface & Peer signal panels on the left and collapsible Route & Security Guard Right Inspector rail on the right (folding cleanly below on `< 620px` containers); plus a Sidebar separating `Active` from `Profiles` with inline IP/endpoint/DNS peek, compact Stale DNS alert strip, and `macOS Menu Bar` footer. Signature interaction: clicking a Peer row or switching to `Routing & DNS` / `Config` updates the active view and Route & Security Guard rail in place while preserving `.sk-sensitive` masking and test-contract selectors.

FORM: 2-Tier Workbench + Route-Guard Rail (dealt lead structure from surface roll, matching `.impeccable/mocks/decision/vpn-assigned.html`), seed:4480bad04935d3cb.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
