---
name: sidekick-api
description: Manage and execute workspace Bruno (.bru) API requests, import Postman collections or cURL commands, and test HTTP endpoints with Sidekick's API Client. Use when the user shares cURL commands, wants to test an API endpoint, or wants to save API requests into the workspace.
---

# Sidekick API Client Workflow

Use `sidekick_api_client` on MCP server `sidekick_sidekick` together with `open_sidekick(view: "api")` to keep API testing reproducible in workspace `.bru` files.

## Workflow
1. Call `sidekick_api_client` with `action: "list"` and `workspace_path` to see existing `.bru` collections and environments.
2. To import an existing cURL command or Postman collection, call `sidekick_api_client` with `action: "import"`, `format: "curl" | "postman" | "bru"`, `rawText`, and `workspace_path`.
3. To save a newly built endpoint into the workspace collection so the user can re-run it visually, call `sidekick_api_client` with `action: "save"`, `workspace_path`, and `request`.
4. To execute an HTTP request, call `sidekick_api_client` with `action: "send"`, `workspace_path`, and `request` (optionally `envId`). Use `action: "history"` to inspect recent requests, or `ws_connect` / `ws_send` / `ws_poll` / `ws_disconnect` for WebSocket endpoints.
5. Offer or open the visual API Client via `open_sidekick(workspace_path, view: "api")` with `[⚡ Open Sidekick](sidecar://sidekick/)`.

## Safety Guardrails
- Ask the user for confirmation before sending mutating (`POST`, `PUT`, `PATCH`, `DELETE`) requests against non-local/production URLs.
- Never print raw authorization tokens or secret `.env` values in chat responses.
