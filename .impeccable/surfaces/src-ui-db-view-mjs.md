---
version: 1
slug: "src-ui-db-view-mjs"
primary_target: "src/ui/db_view.mjs"
related_targets: ["src/ui/styles.css","src/db.mjs"]
---

# Surface Brief — Sidekick Database Module & Interactive ERD

- **Mode:** Operate
- **Scope:** Redesign the Database module in [db_view.mjs](src/ui/db_view.mjs), [styles.css](src/ui/styles.css), and schema metadata enrichment in [db.mjs](src/db.mjs) — covering the Database Sidebar (connection strips, pinned tables, inline column peek), Table Data/Structure view (2-tier contextual toolbar, type-aware cells, clickable FK jumps, unified Right Inspector for row/JSON editing), SQL Runner toolbar & result handling, and the Interactive ER Diagram (HTML node cards + column-anchored SVG edge layer rendered directly from JSON schema data, 1-hop neighborhood isolation, search/jump, and Light/Dark theme parity).
- **Constraints:** Preserve all existing DB tests (`test/db.test.mjs`, `test/db_manager_plus.test.mjs`) including `#dbErdStage`, `.db-erd-stage svg.mmd-svg`, `#btnDbErdZoomIn`, `#btnDbErdZoomReset`, `#btnDbErdThemeLight`, `#btnDbErdThemeDark`, `#btnDbErdInfer`, `#selDbErdSchema`, `[data-erd-table]`, `#btnDbEditCell`, `#dbInlineCellInput`, `#btnDbCommit`, `.db-cell-inspector` (Redis Monitor), read-only & PROD guards, and Privacy Mode masking (`.sk-sensitive`).
- **Confirmed choice:** User selected `Studio Workbench + Contextual Rail` (`optionId: "db-assigned"`, `buildPath: "code"`) on the surface decision page.

## Direction contract

THESIS: Every database surface — sidebar schema tree, table grid, SQL runner, and interactive ER diagram — operates inside one unified Studio Workbench + Contextual Rail layout where 2px telemetry strips, contextual action bars, and column-anchored HTML+SVG ERD cards replace static Mermaid boxes and cramped single-line toolbars.

OWN-WORLD: Inherits Sidekick's Liner-Note Studio Workbench tokens (`--sk-editor-bg`, `--sk-sidebar-bg`, `--sk-tabbar-bg`, `--sk-border`, `--sk-focus`, `--sk-git-added`, `--sk-git-modified`, `--sk-git-deleted`) across all Dark and Light themes, paired with tabular monospace figures, dot-matrix canvas background on the ERD stage, solid Cobalt/slate lines for explicit FKs, and dashed Amber lines for inferred `*_id` relations.

STORY: Developers inspecting a database glance at the sidebar's 2px signal strips and inline column peek, open any table or ER diagram, immediately trace exact `FK -> PK` column lines or isolate a 1-hop neighborhood, jump across foreign keys, and inspect or edit full JSON/row values in the contextual right rail without leaving Sidekick.

FIRST VIEWPORT: Top segmented mode switcher (`Data | Structure | ERD | SQL`) paired with schema/table search and contextual selection bar (`Focus 1-Hop`, `Open Data`); dot-matrix ERD stage with HTML entity cards (showing table name, approx row count, PK/FK badges, expandable columns) and column-anchored SVG curves; collapsible Right Inspector rail for row/JSON editing and ERD relation inspection (folding to a bottom sheet under 620px container width); and left/right Database sidebar with 2px connection telemetry strips, pinned tables, and inline column peek. Signature interaction: clicking a table card or FK column highlights its column-anchored relation paths and loads its FK/column metadata in the Right Inspector while offering 1-hop isolation and direct jump-to-table.

FORM: Studio Workbench + Contextual Rail (dealt lead structure from surface roll, matching `.impeccable/mocks/decision/db-assigned.html`), seed:9f8be3b8c4b3ecfd.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
