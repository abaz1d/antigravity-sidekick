---
version: 1
slug: "src-ui-services-view-mjs"
primary_target: "src/ui/services_view.mjs"
related_targets: ["src/ui/styles.css","src/ui/app.mjs","src/services.mjs"]
---

# Surface Brief — Sidekick Services, Ports & Tasks Workbench

- **Mode:** Operate
- **Scope:** Redesign the Services, Ports & Tasks module in [services_view.mjs](src/ui/services_view.mjs), [styles.css](src/ui/styles.css), and workbench tab integration in [app.mjs](src/ui/app.mjs) — covering a compact Stack Launcher sidebar (unified search filter, `All | Tasks | Ports | Docker` scope tabs, Compose-parented container groups, inline `:port` chips attached to owning tasks, Flutter quick hot-actions bar, adaptive `.ops-empty-card`) paired with a Main-Pane **Services Workbench** tab (`Stack | Map | Ports`) featuring a dot-matrix 1-hop runtime topology map (`Tasks/Compose -> PID/Container -> Port`) and a unified collapsible Right Contextual Inspector (command, `cwd`, bound addresses, terminal/logs jump, and safe inline `SIGTERM`/`SIGKILL`/`Compose Down` confirmations).
- **Constraints:** Preserve all existing tests (`test/services.test.mjs`, `test/services_groups.test.mjs`) including `#btnSvcTermMonitor`, `#btnSvcUsage`, `#btnSvcRefresh`, `#svcPortFilter`, `#svcPortsRows`, `data-svc-ask-kill`, `data-svc-start-all`, `data-svc-stop-all`, `data-svc-task-stop`, `data-svc-task-key`, `data-svc-task-keyslot`, `Other ports on this computer`, `Pinned & Running`, `svc-state-dot idle`, `node · :5173`, `getTaskPickItems`, `startAllPinned`, `stopAllRunning`, `flutterHotReload`, and `flutterHotRestart`. Maintain Light/Dark + 12 preset theme parity via `--sk-*` tokens.
- **Confirmed choice:** User selected `Stack Rail + Topology Workbench & Inspector` (`svc-assigned`) in `Operate` mode.

## Direction contract

THESIS: Services, Ports, and Docker stop living as four disconnected sidebar accordions; instead, a compact Stack Launcher sidebar links tasks, containers, and owned ports directly, while a Main-Pane Services Workbench (`Stack | Map | Ports`) pairs a 1-hop runtime topology canvas with one unified Right Contextual Inspector.

OWN-WORLD: Inherits Sidekick's Liner-Note Studio Workbench tokens (`--sk-editor-bg`, `--sk-sidebar-bg`, `--sk-tabbar-bg`, `--sk-border`, `--sk-focus`, `--sk-git-added`, `--sk-git-modified`, `--sk-git-deleted`) across Dark, Light, and all curated presets, paired with `tabular-nums` telemetry, dot-matrix topology canvas, and Cobalt/Emerald/Amber/Coral status discipline.

STORY: Developers glance at the sidebar to start their pinned Compose + app stack, click any inline `:port` chip to open it, or launch the Services Workbench to trace which task or container holds a port, isolate its 1-hop neighbors on the Map, inspect its command/process/logs, and safely terminate or restart it from the Right Inspector.

FIRST VIEWPORT: Sidebar opens with unified search filter, `All | Tasks | Ports | Docker` scope pills, Compose-grouped containers, and inline port badges on running tasks, plus a Workbench launch button in the header. Main-Pane Services Workbench opens to a segmented mode bar (`Stack | Map | Ports`) and Stack orchestration bar (`Start Stack / Stop All / Refresh`), displaying either the structured Stack grid, the interactive dot-matrix `Compose/Task -> PID/Container -> Port` topology with 1-hop isolation, or the Port Radar, alongside a collapsible Right Contextual Inspector (folding into a bottom drawer below 620px container width).

FORM: Stack Rail + Topology Workbench & Inspector (1st dealt structure at index 3, `seed:635f23daa43d79ae`), matching `.impeccable/mocks/decision/svc-assigned.html`.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
