---
version: 1
slug: "src-ui-template-html"
primary_target: "src/ui/template.html"
related_targets: []
---

# Surface Brief — Sidekick Workbench Shell & Views

- **Mode:** Operate
- **Scope:** Full workbench overhaul across [template.html](src/ui/template.html), core & view stylesheets (`styles.css`, `vscode_parity.css`, `explorer.css`, `search.css`, `git.css`, `editor.css`, `terminal.css`), and theme sync / view-rendering details across the 8 primary views (`explorer`, `search`, `git`, `vpn`, `hosts`, `api`, `db`, `services`) plus the Terminal Drawer, Command Palette, Welcome state, Settings, and Toasts.
- **Constraints:** Preserve `assets/logo.svg` footprint mark, all keyboard shortcuts, Monaco Editor (`monaco-editor`) & `xterm.js` core behaviors, MCP/CLI integrations, Privacy Mode masking, read-only/prod DB guards, and full Dark/Light theme parity synced with Antigravity Desktop host context.
- **Confirmed choice:** User selected `Liner-Note Studio Workbench` (`optionId: "assigned"`, `buildPath: "code"`) on the visual direction decision page.

## Direction contract

THESIS: Every Sidekick view shares one quiet, precision-calibrated Liner-Note Studio surface where stepped matte grounds, 1px hairline seams, and compact color-coded telemetry strips replace generic VS Code `#181818` boxes and `#0078d4` outlines.

OWN-WORLD: Matte carbon (`#111214` rail/canvas, `#15171A` elevated headers/status, `#181B20` sidebar/cards) in Dark mode and cool alabaster (`#F4F5F7` canvas, `#FFFFFF` elevated surfaces, `#ECEEF2` sidebar/rail) in Light mode, divided strictly by 1px hairline borders (`#24272D` / `#DFE3EA`), Inter UI sans with tabular JetBrains/SF Mono figures, cobalt focus (`#3B82F6`/`#2563EB`), emerald live (`#22C55E`/`#16A34A`), amber modified (`#F59E0B`/`#D97706`), and coral error (`#EF4444`/`#DC2626`).

STORY: Developers inside Antigravity Desktop glance at the right-hand panel, immediately read workspace/branch/live VPN-Service-DB telemetry from crisp coded strips and tabular rows, navigate any of the 8 tools by muscle memory, and edit code, SQL, diffs, or terminals with zero visual fatigue.

FIRST VIEWPORT: Right-aligned 46px Activity Rail with active indicator pill and edge marker, 260–310px Sidebar with crisp uppercase view header and segmented sections, Main Editor/Viewer pane featuring integrated file tabs with semantic leading color ticks, compact breadcrumb bar with live status pill, clean Welcome/Empty liner-note index card (preserving `logo.svg` + quick-start actions + shortcut table), collapsible bottom Terminal Drawer, and bottom 26px Status Bar. Signature interaction: coded signal-strip indicator on active tabs, selected rows, and live service/VPN/DB rows, paired with tactile 140ms state transitions and `view-transition` / subtle panel crossfade.

FORM: Candidate 7 (Liner-Note Studio Workbench — mastering sleeves & technical liner-note indexes), position 7 of 7 grounded directions, seed:95d1c8ca513c1c1b. Raised by Emission Line Rail (disciplined 1px hairlines, zero drop-shadow bloat), Airport Wayfinding (predictable top-right action placement), Factory Catalog Sleeve (matte negative space framing compact color strips beside readable labels), and Timetable Slide Rack (rank via weight, uppercase micro-labels, and polarity reversal at a fixed compact UI scale).

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
