---
version: 1
slug: "src-ui-api-view-mjs"
primary_target: "src/ui/api_view.mjs"
related_targets: ["src/ui/styles.css","src/ui/vscode_parity.css","src/api_client.mjs"]
---

# Surface Brief — Sidekick API Client Workbench

- **Mode:** Operate
- **Scope:** Redesign the API Client in [api_view.mjs](src/ui/api_view.mjs), [styles.css](src/ui/styles.css), and [vscode_parity.css](src/ui/vscode_parity.css) — covering the 2-tier Studio header + compound URL omnibar, draggable Request/Response split sash (`Split V / Split H`), line-numbered & JSON-linted Body editor, password/token eye toggles, interactive Response viewer (`Pretty | Tree | Raw | Preview`, inline search, click-to-Capture/Assert from JSON Tree), collapsible Right Inspector Rail (`Vars | Code | Trace | Frame`), upgraded Sidebar (Pinned requests, last-status telemetry, Codicon Env Editor with secret eye toggles), and full-pane Collection Runner Report option.
- **Constraints:** Preserve all existing API tests (`test/api_client.test.mjs`, `test/api_view_dom.test.mjs`) including `#actApiNew`, `#actApiRefresh`, `#actApiMore`, `#apiEnvSelect`, `#btnApiToggleVars`, `#btnApiRuntimeClear`, `#btnApiEnvMore`, `#apiEnvForm`, `#apiRunReport`, `#apiRunReportClose`, `#btnApiSend`, `#btnApiConnect`, `#btnApiSave`, `#btnApiCopyCurl`, `#apiMethodSel`, `#apiUrlInput`, `[data-req-tab]`, `[data-res-tab]`, `[data-kv-kind]`, `#btnApiPrettyToggle`, `#btnApiCopyRes`, and Privacy Mode masking (`.sk-sensitive`).
- **Direction:** Inherits Sidekick's *Liner-Note Studio Workbench* + *Studio Workbench + Contextual Rail* grammar established in [src-ui-db-view-mjs.md](src-ui-db-view-mjs.md) and [DESIGN.md](DESIGN.md).
